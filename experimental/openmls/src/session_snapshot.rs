use openmls_rust_crypto::MemoryStorage;
use tls_codec::{
    DeserializeBytes, Serialize, Size, TlsByteVecU16, TlsByteVecU32, TlsDeserializeBytes,
    TlsSerialize, TlsSize, TlsVecU32,
};
use wasm_bindgen::JsError;

pub(super) const MAX_DIRECT_SNAPSHOT: usize = 1024 * 1024;
pub(super) const MAX_DEVICE_SNAPSHOT: usize = 512 * 1024;
#[cfg(not(feature = "group-capacity-probe"))]
pub(super) const MAX_CONVERSATION_SNAPSHOT: usize = 3 * 1024 * 1024;
#[cfg(feature = "group-capacity-probe")]
pub(super) const MAX_CONVERSATION_SNAPSHOT: usize = 128 * 1024 * 1024;

#[derive(TlsSize, TlsSerialize, TlsDeserializeBytes)]
struct StorageEntry {
    key: TlsByteVecU16,
    value: TlsByteVecU32,
}

pub(super) fn export(storage: &MemoryStorage, limit: usize) -> Result<Vec<u8>, JsError> {
    let values = storage
        .values
        .read()
        .map_err(|_| JsError::new("OpenMLS snapshot storage read"))?;
    let storage_bytes = values.iter().try_fold(0usize, |total, (key, value)| {
        let next = total.checked_add(key.len())?.checked_add(value.len())?;
        (next <= limit).then_some(next)
    });
    if storage_bytes.is_none() {
        return Err(JsError::new("OpenMLS snapshot size"));
    }
    let entries = values
        .iter()
        .map(|(key, value)| StorageEntry {
            key: key.clone().into(),
            value: value.clone().into(),
        })
        .collect::<Vec<_>>();
    let entries = TlsVecU32::from(entries);
    if entries.tls_serialized_len() > limit {
        return Err(JsError::new("OpenMLS snapshot size"));
    }
    entries
        .tls_serialize_detached()
        .map_err(|_| JsError::new("OpenMLS snapshot encoding"))
}

pub(super) fn restore(bytes: &[u8], storage: &MemoryStorage, limit: usize) -> Result<(), JsError> {
    if bytes.is_empty() || bytes.len() > limit {
        return Err(JsError::new("OpenMLS snapshot size"));
    }
    let entries = TlsVecU32::<StorageEntry>::tls_deserialize_exact_bytes(bytes)
        .map_err(|_| JsError::new("OpenMLS snapshot decoding"))?;
    let mut values = storage
        .values
        .write()
        .map_err(|_| JsError::new("OpenMLS snapshot storage write"))?;
    for entry in entries.into_vec() {
        if values
            .insert(entry.key.into_vec(), entry.value.into_vec())
            .is_some()
        {
            return Err(JsError::new("OpenMLS snapshot duplicate storage entry"));
        }
    }
    Ok(())
}
