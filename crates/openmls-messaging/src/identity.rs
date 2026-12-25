use crate::direct::SUITE;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::{OpenMlsProvider, crypto::OpenMlsCrypto, signatures::Signer};
use tls_codec::{DeserializeBytes, Serialize};
use wasm_bindgen::prelude::*;

const MAX_IDENTITY: usize = 4096;
const MAX_STATEMENT: usize = 8192;

#[wasm_bindgen]
pub struct RecoveryIdentity(SignatureKeyPair);

#[wasm_bindgen]
impl RecoveryIdentity {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Result<Self, JsError> {
        SignatureKeyPair::new(SUITE.signature_algorithm())
            .map(Self)
            .map_err(|_| JsError::new("OpenMLS recovery identity generation"))
    }

    pub fn restore(bytes: &[u8]) -> Result<RecoveryIdentity, JsError> {
        if bytes.is_empty() || bytes.len() > MAX_IDENTITY {
            return Err(JsError::new("OpenMLS recovery identity size"));
        }
        let identity = SignatureKeyPair::tls_deserialize_exact_bytes(bytes)
            .map_err(|_| JsError::new("OpenMLS recovery identity encoding"))?;
        if identity.signature_scheme() != SUITE.signature_algorithm() {
            return Err(JsError::new("OpenMLS recovery identity suite"));
        }
        Ok(Self(identity))
    }

    pub fn signing_key(&self) -> Vec<u8> {
        self.0.to_public_vec()
    }

    pub fn export_for_capsule(&self) -> Result<Vec<u8>, JsError> {
        self.0
            .tls_serialize_detached()
            .map_err(|_| JsError::new("OpenMLS recovery identity export"))
    }

    pub fn sign(&self, statement: &[u8]) -> Result<Vec<u8>, JsError> {
        if statement.is_empty() || statement.len() > MAX_STATEMENT {
            return Err(JsError::new("OpenMLS recovery statement size"));
        }
        self.0
            .sign(statement)
            .map_err(|_| JsError::new("OpenMLS recovery signature"))
    }
}

#[wasm_bindgen]
pub fn verify_identity_signature(key: &[u8], statement: &[u8], signature: &[u8]) -> bool {
    if key.len() != 1312 || signature.len() != 2420 || statement.len() > MAX_STATEMENT {
        return false;
    }
    OpenMlsRustCrypto::default()
        .crypto()
        .verify_signature(SUITE.signature_algorithm(), statement, key, signature)
        .is_ok()
}
