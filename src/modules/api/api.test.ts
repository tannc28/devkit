import { describe, expect, it } from "vitest";
import { render, variablesIn } from "./template";
import { parseCurl, shellWords, toCurl } from "./curl";
import { importOpenApi, importPostman, importAny } from "./importers";
import { envFromYaml, envToYaml, extract, newRequest, paramsFromUrl, requestFromYaml, requestToYaml, urlWithParams } from "./model";
import { pickActiveEnv, resolveRequest } from "./resolve";

describe("template", () => {
  it("substitutes env vars, nested vars and built-ins", () => {
    const r = render("{{base}}/users/{{ id }}?t={{timestamp}}&u={{uuid}}", { base: "{{proto}}://api", proto: "https", id: "7" });
    expect(r.text).toMatch(/^https:\/\/api\/users\/7\?t=\d{10}&u=[0-9a-f-]{36}$/);
    expect(r.missing).toEqual([]);
  });
  it("reports missing vars and survives cycles", () => {
    expect(render("{{nope}}", {}).missing).toEqual(["nope"]);
    expect(render("{{a}}", { a: "{{b}}", b: "{{a}}" }).text).toMatch(/\{\{[ab]\}\}/);
    expect(variablesIn("{{a}} {{ b }} {{a}}")).toEqual(["a", "b"]);
  });
  it("{{now}} is ISO-8601", () => {
    expect(render("{{now}}", {}).text).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });
});

describe("curl", () => {
  it("splits shell words like a POSIX shell", () => {
    expect(shellWords(`curl -H 'a: b c' "x\\"y" $'l1\\nl2' plain\\ word`)).toEqual(["curl", "-H", "a: b c", 'x"y', "l1\nl2", "plain word"]);
  });
  it("parses a devtools-style curl with JSON body", () => {
    const r = parseCurl(`curl 'https://api.example.com/v1/items?limit=5' \\\n  -H 'Authorization: Bearer abc' \\\n  -H 'content-type: application/json' \\\n  --data-raw '{"name":"x"}' --compressed`);
    expect(r.method).toBe("POST");
    expect(r.url).toBe("https://api.example.com/v1/items?limit=5");
    expect(r.params).toEqual([{ key: "limit", value: "5", enabled: true }]);
    expect(r.headers.map((h) => h.key)).toEqual(["Authorization", "content-type"]);
    expect(r.body.type).toBe("json");
    expect(JSON.parse(r.body.text)).toEqual({ name: "x" });
  });
  it("parses form, -u and -G", () => {
    expect(parseCurl("curl -F a=1 -F b=2 http://x/up").body.form.length).toBe(2);
    expect(parseCurl("curl -u bob:secret http://x").auth).toEqual({ type: "basic", username: "bob", password: "secret" });
    const g = parseCurl("curl -G -d q=1 -d r=2 http://x/s");
    expect(g.method).toBe("GET");
    expect(g.url).toBe("http://x/s?q=1&r=2");
  });
  it("round-trips through toCurl", () => {
    const text = toCurl({ method: "PUT", url: "http://x/a?b=1", headers: [["X-A", "it's"]], body: '{"k":1}' });
    const back = parseCurl(text);
    expect(back.method).toBe("PUT");
    expect(back.headers[0].value).toBe("it's");
    expect(JSON.parse(back.body.text)).toEqual({ k: 1 });
  });
});

describe("importers", () => {
  it("imports Postman v2.1 with folders, auth inheritance and bodies", () => {
    const pm = {
      info: { name: "Shop", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
      auth: { type: "bearer", bearer: [{ key: "token", value: "{{token}}" }] },
      variable: [{ key: "base", value: "http://localhost:8080" }],
      item: [
        { name: "Orders", item: [{ name: "Create order", request: { method: "POST", url: { raw: "{{base}}/orders?dry=1" }, header: [{ key: "X-Req", value: "1" }], body: { mode: "raw", raw: '{"sku":"A"}', options: { raw: { language: "json" } } } } }] },
        { name: "Login", request: { method: "POST", url: "{{base}}/login", auth: { type: "noauth" }, body: { mode: "urlencoded", urlencoded: [{ key: "u", value: "x" }] } } },
      ],
    };
    const c = importPostman(JSON.stringify(pm));
    expect(c.name).toBe("Shop");
    expect(c.variables[0]).toEqual({ key: "base", value: "http://localhost:8080", enabled: true });
    expect(c.requests[0].folder).toBe("Orders");
    expect(c.requests[0].request.auth).toEqual({ type: "bearer", token: "{{token}}" });
    expect(c.requests[0].request.body.type).toBe("json");
    expect(c.requests[0].request.params[0].key).toBe("dry");
    expect(c.requests[1].request.auth.type).toBe("none");
    expect(c.requests[1].request.body.type).toBe("urlencoded");
  });
  it("imports OpenAPI 3 YAML with refs and example bodies", () => {
    const spec = `openapi: 3.0.3
info: { title: Pets }
servers: [{ url: "https://pets.test/v1/" }]
paths:
  /pets/{petId}:
    get:
      operationId: getPet
      tags: [pets]
      parameters:
        - { name: petId, in: path, required: true, schema: { type: string } }
        - { name: verbose, in: query, schema: { type: boolean } }
  /pets:
    post:
      summary: Create pet
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/Pet" }
components:
  schemas:
    Pet:
      type: object
      properties:
        name: { type: string, example: Rex }
        age: { type: integer }
        tags: { type: array, items: { type: string } }
`;
    const c = importOpenApi(spec);
    expect(c.variables).toEqual([{ key: "baseUrl", value: "https://pets.test/v1", enabled: true }]);
    const get = c.requests.find((r) => r.request.method === "GET")!;
    expect(get.request.url).toBe("{{baseUrl}}/pets/{{petId}}");
    expect(get.folder).toBe("pets");
    expect(get.request.params).toEqual([{ key: "verbose", value: "", enabled: false }]);
    const post = c.requests.find((r) => r.request.method === "POST")!;
    expect(JSON.parse(post.request.body.text)).toEqual({ name: "Rex", age: 0, tags: ["string"] });
    expect(importAny(spec).name).toBe("Pets");
  });
  it("rejects unknown formats", () => {
    expect(() => importAny("hello")).toThrow(/unrecognised/);
  });
});

describe("model", () => {
  it("keeps params and URL in sync with {{vars}} intact", () => {
    const p = paramsFromUrl("{{base}}/s?q=a%20b&tag={{tag}}&flag");
    expect(p).toEqual([
      { key: "q", value: "a b", enabled: true },
      { key: "tag", value: "{{tag}}", enabled: true },
      { key: "flag", value: "", enabled: true },
    ]);
    expect(urlWithParams("{{base}}/s?old=1", p)).toBe("{{base}}/s?q=a%20b&tag={{tag}}&flag");
  });
  it("round-trips request YAML", () => {
    const r = newRequest({ name: "Get user", method: "POST", url: "{{base}}/u", headers: [{ key: "A", value: "1", enabled: false }], body: { type: "json", text: '{"a":1}', form: [] }, post: [{ from: "json", path: "data.id", variable: "userId", enabled: true }] });
    const back = requestFromYaml(requestToYaml(r), "c/get-user.yaml");
    expect(back.name).toBe("Get user");
    expect(back.headers).toEqual([{ key: "A", value: "1", enabled: false }]);
    expect(back.body).toEqual(r.body);
    expect(back.post).toEqual(r.post);
    expect(requestToYaml(r)).not.toContain("params");
  });
  it("environment YAML stores only secret names", () => {
    const y = envToYaml({ name: "dev", variables: [{ key: "base", value: "http://x", enabled: true }, { key: "token", value: "", enabled: true, secret: true }], secrets: { token: "dev-token" } });
    expect(y).toContain("token: dev-token");
    expect(y).not.toMatch(/value:/);
    const e = envFromYaml(y);
    expect(e.secrets).toEqual({ token: "dev-token" });
    expect(e.variables.find((v) => v.key === "token")?.secret).toBe(true);
  });
  it("extracts values for request chaining", () => {
    const res = { status: 201, headers: [["X-Request-Id", "r-1"]] as [string, string][], body: '{"data":{"items":[{"id":42}]},"token":"abc"}' };
    expect(extract({ from: "json", path: "data.items[0].id", variable: "id", enabled: true }, res)).toBe("42");
    expect(extract({ from: "json", path: "$.token", variable: "t", enabled: true }, res)).toBe("abc");
    expect(extract({ from: "header", path: "x-request-id", variable: "r", enabled: true }, res)).toBe("r-1");
    expect(extract({ from: "status", path: "", variable: "s", enabled: true }, res)).toBe("201");
    expect(extract({ from: "regex", path: '"token":"(\\w+)"', variable: "t", enabled: true }, res)).toBe("abc");
  });
});

describe("resolveRequest", () => {
  it("applies vars, auth, params and JSON content type", () => {
    const r = newRequest({ method: "POST", url: "{{base}}/items", params: [{ key: "page", value: "{{p}}", enabled: true }], auth: { type: "apikey", key: "X-Key", value: "{{k}}", in: "header" }, body: { type: "json", text: '{"n":"{{name}}"}', form: [] } });
    const { wire, missing } = resolveRequest(r, { base: "http://h", p: "2", k: "secret" });
    expect(wire.url).toBe("http://h/items?page=2");
    expect(wire.headers).toContainEqual(["X-Key", "secret"]);
    expect(wire.headers).toContainEqual(["Content-Type", "application/json"]);
    expect(wire.body).toBe('{"n":"{{name}}"}');
    expect(missing).toEqual(["name"]);
  });
  it("builds GraphQL bodies and basic auth", () => {
    const r = newRequest({ kind: "graphql", url: "localhost:4000/graphql", graphql: { query: "query { me { id } }", variables: '{"x": "{{v}}"}' }, auth: { type: "basic", username: "a", password: "b" } });
    const { wire } = resolveRequest(r, { v: "1" });
    expect(wire.method).toBe("POST");
    expect(wire.url).toBe("http://localhost:4000/graphql");
    expect(JSON.parse(wire.body!)).toEqual({ query: "query { me { id } }", variables: { x: "1" } });
    expect(wire.headers).toContainEqual(["Authorization", "Basic YTpi"]);
  });
});

import { valueFromFile } from "./model";
describe("environment file variables", () => {
  it("reads KEY=value lines and whole files", () => {
    const text = "# token file\nDEV=aaa\nexport SIT=\"bbb.ccc\"\nUAT = 'u'\n";
    expect(valueFromFile(text, "SIT")).toBe("bbb.ccc");
    expect(valueFromFile(text, "UAT")).toBe("u");
    expect(valueFromFile(text, "PROD")).toBeUndefined();
    expect(valueFromFile("  glpat-xyz\n")).toBe("glpat-xyz");
    const e = envFromYaml("name: sit\nvariables:\n  - baseUrl: https://x\nfiles:\n  token: { path: ~/t.env, key: SIT }\n");
    expect(e.files).toEqual({ token: { path: "~/t.env", key: "SIT" } });
    expect(e.variables.map((v) => v.key)).toEqual(["baseUrl", "token"]);
    expect(envToYaml(e)).toContain("key: SIT");
  });
});

describe("pickActiveEnv", () => {
  it("keeps the current env, honours an explicit 'No environment', else falls back to the first", () => {
    expect(pickActiveEnv("sit", ["dev", "sit"], false)).toBe("sit");
    expect(pickActiveEnv(null, ["dev", "sit"], true)).toBeNull();
    expect(pickActiveEnv(null, ["dev", "sit"], false)).toBe("dev");
    expect(pickActiveEnv("gone", ["dev"], false)).toBe("dev");
    expect(pickActiveEnv(null, [], false)).toBeNull();
  });
  it("resolves without an environment: built-ins work, env variables stay missing", () => {
    const r = { ...newRequest(), url: "{{baseUrl}}/x?id={{uuid}}" };
    const { wire, missing } = resolveRequest(r, {});
    expect(missing).toEqual(["baseUrl"]);
    expect(wire.url).not.toContain("{{uuid}}");
  });
});
