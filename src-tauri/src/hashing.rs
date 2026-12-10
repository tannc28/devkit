use crate::error::{AppError, AppResult};
use hmac::{Hmac, Mac};
use md5::Md5;
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha384, Sha512};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

macro_rules! hmac_hex {
    ($t:ty, $key:expr, $data:expr) => {{
        let mut m = <Hmac<$t> as Mac>::new_from_slice($key).map_err(|e| AppError::msg(e.to_string()))?;
        m.update($data);
        hex(&m.finalize().into_bytes())
    }};
}

pub fn digest(algo: &str, data: &[u8], hmac_key: Option<&[u8]>) -> AppResult<String> {
    Ok(match (algo, hmac_key) {
        ("md5", None) => hex(&Md5::digest(data)),
        ("sha1", None) => hex(&Sha1::digest(data)),
        ("sha256", None) => hex(&Sha256::digest(data)),
        ("sha384", None) => hex(&Sha384::digest(data)),
        ("sha512", None) => hex(&Sha512::digest(data)),
        ("md5", Some(k)) => hmac_hex!(Md5, k, data),
        ("sha1", Some(k)) => hmac_hex!(Sha1, k, data),
        ("sha256", Some(k)) => hmac_hex!(Sha256, k, data),
        ("sha384", Some(k)) => hmac_hex!(Sha384, k, data),
        ("sha512", Some(k)) => hmac_hex!(Sha512, k, data),
        _ => return Err(AppError::msg(format!("unknown hash algorithm {algo}"))),
    })
}

/// Hashes `text` with every supported algorithm at once (the UI shows them side by side).
#[tauri::command]
pub fn hash_text(text: String, hmac_key: Option<String>) -> AppResult<Vec<(String, String)>> {
    let key = hmac_key.filter(|k| !k.is_empty());
    ["md5", "sha1", "sha256", "sha384", "sha512"]
        .iter()
        .map(|a| Ok((a.to_string(), digest(a, text.as_bytes(), key.as_deref().map(str::as_bytes))?)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn known_vectors() {
        assert_eq!(digest("md5", b"abc", None).unwrap(), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(digest("sha1", b"abc", None).unwrap(), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(digest("sha256", b"abc", None).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        // RFC 4231 test case 2
        assert_eq!(
            digest("sha256", b"what do ya want for nothing?", Some(b"Jefe")).unwrap(),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert!(digest("crc32", b"", None).is_err());
    }
}
