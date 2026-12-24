use crate::direct::SUITE;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::{
    OpenMlsProvider,
    crypto::OpenMlsCrypto,
    types::{HpkeCiphertext, HpkeKeyPair},
};
use tls_codec::{DeserializeBytes, Serialize};
use wasm_bindgen::prelude::*;

const PURPOSE: &[u8] = b"0xDMme OpenMLS experimental archive v1";
const SEED_BYTES: usize = 48;
const KEY_BYTES: usize = 32;
const MAX_CONTEXT_BYTES: usize = 1024;
const MAX_ENVELOPE_BYTES: usize = 2048;

fn key_pair(provider: &OpenMlsRustCrypto, seed: &[u8]) -> Result<HpkeKeyPair, JsError> {
    if seed.len() != SEED_BYTES {
        return Err(JsError::new("archive seed length"));
    }
    provider
        .crypto()
        .derive_hpke_keypair(SUITE.hpke_config(), seed)
        .map_err(|_| JsError::new("archive key derivation"))
}

fn validate_context(context: &[u8]) -> Result<(), JsError> {
    if context.is_empty() || context.len() > MAX_CONTEXT_BYTES {
        return Err(JsError::new("archive context length"));
    }
    Ok(())
}

#[wasm_bindgen]
pub fn archive_public_key(seed: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(key_pair(&OpenMlsRustCrypto::default(), seed)?.public)
}

#[wasm_bindgen]
pub fn seal_archive_key(public: &[u8], context: &[u8], key: &[u8]) -> Result<Vec<u8>, JsError> {
    validate_context(context)?;
    if key.len() != KEY_BYTES || public.is_empty() || public.len() > MAX_ENVELOPE_BYTES {
        return Err(JsError::new("archive content key length"));
    }
    OpenMlsRustCrypto::default()
        .crypto()
        .hpke_seal(SUITE.hpke_config(), public, PURPOSE, context, key)
        .map_err(|_| JsError::new("archive HPKE seal"))?
        .tls_serialize_detached()
        .map_err(|_| JsError::new("archive envelope encoding"))
}

#[wasm_bindgen]
pub fn open_archive_key(seed: &[u8], context: &[u8], wire: &[u8]) -> Result<Vec<u8>, JsError> {
    validate_context(context)?;
    if wire.is_empty() || wire.len() > MAX_ENVELOPE_BYTES {
        return Err(JsError::new("archive envelope length"));
    }
    let provider = OpenMlsRustCrypto::default();
    let pair = key_pair(&provider, seed)?;
    let ciphertext = HpkeCiphertext::tls_deserialize_exact_bytes(wire)
        .map_err(|_| JsError::new("archive envelope decoding"))?;
    provider
        .crypto()
        .hpke_open(
            SUITE.hpke_config(),
            &ciphertext,
            &pair.private,
            PURPOSE,
            context,
        )
        .map_err(|_| JsError::new("archive HPKE open"))
}
