# UI research behind the DevKit design tokens (2026-12-10)

Values marked "(recommendation)" are design choices, not quotes from a source.

## Principles
- Few inputs, perceptual colour space, neutral chrome; accent only where it means something. Linear redesign: https://linear.app/now/how-we-redesigned-the-linear-ui
- Neutral scale with fixed roles (app bg, subtle bg, element, hover, active, borders, text). Radix Colors: https://www.radix-ui.com/colors/docs/palette-composition/understanding-the-scale , https://raw.githubusercontent.com/radix-ui/colors/main/src/dark.ts (slateDark L 0.179 / 0.213 / 0.252 / 0.283 / 0.312 / 0.347)
- Role-per-step colour system: https://vercel.com/geist/colors
- Borders carry structure; chrome uses few background layers. Vitesse theme: https://raw.githubusercontent.com/antfu/vscode-theme-vitesse/main/themes/vitesse-dark.json
- Dense tools use a 13 px UI font with a small size/weight vocabulary: https://plugins.jetbrains.com/docs/intellij/typography.html , https://vercel.com/geist/typography , https://primer.style/foundations/typography
- Status colours as 10–15 % tinted backgrounds, not solid fills: https://raw.githubusercontent.com/primer/primitives/main/src/tokens/functional/color/bgColor.json5

## What changed in DevKit
| Before | After |
|---|---|
| Cyan accent L 0.78 used for fills | Accent L 0.68 dark / 0.55 light, used for selection, focus, primary button, active tab only |
| Gray chroma 0.008–0.012 | Chroma 0.004–0.006, hue 255 (Radix slate) |
| 30 px controls, 7 px radius | 28 px controls (24 compact), radius 6 controls / 8 panels / 10 dialogs |
| Uppercase small labels | Sentence-case 12 px labels in tertiary text |
| 26 px tree and grid rows, zebra grid, mono headers | 24 px rows, no zebra, sans 12/500 headers, tabular numbers |
| Own syntax colours | Vitesse dark/light syntax palette |
| 52 px activity bar | 44 px, 2 px accent bar on the active item |
