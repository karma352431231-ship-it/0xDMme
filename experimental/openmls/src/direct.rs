use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::{OpenMlsProvider, signatures::Signer};
use tls_codec::{DeserializeBytes, Serialize};
use wasm_bindgen::prelude::*;

mod conversation;

#[cfg(feature = "session-persistence-probe")]
use crate::session_snapshot;

pub(crate) const SUITE: Ciphersuite =
    Ciphersuite::MLS_128_MLKEM768X25519_CHACHA20POLY1305_SHA384_MLDSA44;
const MAX_PACKET: usize = 48 * 1024;
const MAX_MESSAGE: usize = 8 * 1024;

#[wasm_bindgen]
pub fn wire_suite() -> u16 {
    u16::from(SUITE)
}

fn check_peer(
    credential: &Credential,
    key: &[u8],
    device_id: &str,
    expected_key: &[u8],
) -> Result<(), JsError> {
    let expected = BasicCredential::new(device_id.as_bytes().to_vec()).into();
    if credential != &expected || key != expected_key {
        return Err(JsError::new(
            "OpenMLS peer differs from the authorized device",
        ));
    }
    Ok(())
}

fn wire(message: &MlsMessageOut) -> Result<Vec<u8>, JsError> {
    message
        .tls_serialize_detached()
        .map_err(|_| JsError::new("OpenMLS wire encoding"))
}

fn decode(bytes: &[u8]) -> Result<MlsMessageIn, JsError> {
    decode_bounded(bytes, MAX_PACKET)
}

fn decode_bounded(bytes: &[u8], limit: usize) -> Result<MlsMessageIn, JsError> {
    if bytes.is_empty() || bytes.len() > limit {
        return Err(JsError::new("OpenMLS packet size"));
    }
    MlsMessageIn::tls_deserialize_exact_bytes(bytes)
        .map_err(|_| JsError::new("OpenMLS wire decoding"))
}

#[wasm_bindgen]
pub struct DirectDevice {
    provider: OpenMlsRustCrypto,
    signer: SignatureKeyPair,
    credential: CredentialWithKey,
    group: Option<MlsGroup>,
}

#[wasm_bindgen]
impl DirectDevice {
    #[wasm_bindgen(constructor)]
    pub fn new(device_id: &str) -> Result<Self, JsError> {
        if device_id.is_empty() || device_id.len() > 64 {
            return Err(JsError::new("OpenMLS device identifier"));
        }
        let provider = OpenMlsRustCrypto::default();
        let signer = SignatureKeyPair::new(SUITE.signature_algorithm())
            .map_err(|_| JsError::new("OpenMLS device signing key generation"))?;
        Ok(Self::from_signer(device_id, provider, signer))
    }

    pub fn signing_key(&self) -> Vec<u8> {
        self.signer.to_public_vec()
    }

    pub fn key_package(&self) -> Result<Vec<u8>, JsError> {
        KeyPackage::builder()
            .build(SUITE, &self.provider, &self.signer, self.credential.clone())
            .map_err(|_| JsError::new("OpenMLS key package generation"))?
            .key_package()
            .tls_serialize_detached()
            .map_err(|_| JsError::new("OpenMLS key package encoding"))
    }

    pub fn sign_statement(&self, statement: &[u8]) -> Result<Vec<u8>, JsError> {
        if statement.is_empty() || statement.len() > MAX_MESSAGE {
            return Err(JsError::new("OpenMLS archive statement size"));
        }
        self.signer
            .sign(statement)
            .map_err(|_| JsError::new("OpenMLS archive signature"))
    }

    pub fn start(
        &mut self,
        package: &[u8],
        device_id: &str,
        key: &[u8],
    ) -> Result<Vec<u8>, JsError> {
        if self.group.is_some() || package.is_empty() || package.len() > MAX_PACKET {
            return Err(JsError::new("OpenMLS cannot start this direct session"));
        }
        let package = self.verify_package(package, device_id, key)?;
        self.start_group(&[package], MAX_PACKET)
    }

    pub fn join(&mut self, wire: &[u8], device_id: &str, key: &[u8]) -> Result<(), JsError> {
        if self.group.is_some() {
            return Err(JsError::new("OpenMLS device already joined"));
        }
        let staged = self.stage_group_join(wire, MAX_PACKET, (device_id, key), None)?;
        if staged.group_context().ciphersuite() != SUITE || staged.members().count() != 2 {
            return Err(JsError::new(
                "OpenMLS unexpected direct session suite or membership",
            ));
        }
        self.complete_group_join(staged)
    }

    pub fn send(&mut self, message: &[u8]) -> Result<Vec<u8>, JsError> {
        if message.is_empty() || message.len() > MAX_MESSAGE {
            return Err(JsError::new("OpenMLS direct plaintext size"));
        }
        let group = self
            .group
            .as_mut()
            .ok_or_else(|| JsError::new("OpenMLS missing direct session"))?;
        let encrypted = group
            .create_message(&self.provider, &self.signer, message)
            .map_err(|_| JsError::new("OpenMLS direct encryption"))?;
        wire(&encrypted)
    }

    /// The public identifier binds application messages to the opened group.
    pub fn session_id(&self) -> Result<Vec<u8>, JsError> {
        self.group
            .as_ref()
            .map(|group| group.group_id().to_vec())
            .ok_or_else(|| JsError::new("OpenMLS missing direct session"))
    }

    pub fn receive(&mut self, wire: &[u8]) -> Result<Vec<u8>, JsError> {
        self.receive_application(wire, |_, _| Ok(()))
    }
}

impl DirectDevice {
    fn from_signer(device_id: &str, provider: OpenMlsRustCrypto, signer: SignatureKeyPair) -> Self {
        let credential = CredentialWithKey {
            credential: BasicCredential::new(device_id.as_bytes().to_vec()).into(),
            signature_key: signer.to_public_vec().into(),
        };
        Self {
            provider,
            signer,
            credential,
            group: None,
        }
    }
}

impl DirectDevice {
    fn verify_package(&self, wire: &[u8], id: &str, key: &[u8]) -> Result<KeyPackage, JsError> {
        if wire.is_empty() || wire.len() > MAX_PACKET {
            return Err(JsError::new("OpenMLS key package size"));
        }
        let package = KeyPackageIn::tls_deserialize_exact_bytes(wire)
            .map_err(|_| JsError::new("OpenMLS key package decoding"))?
            .validate(self.provider.crypto(), ProtocolVersion::Mls10)
            .map_err(|_| JsError::new("OpenMLS key package verification"))?;
        let leaf = package.leaf_node();
        check_peer(leaf.credential(), leaf.signature_key().as_slice(), id, key)?;
        Ok(package)
    }

    fn start_group(&mut self, packages: &[KeyPackage], limit: usize) -> Result<Vec<u8>, JsError> {
        let config = MlsGroupCreateConfig::builder()
            .ciphersuite(SUITE)
            .use_ratchet_tree_extension(true)
            .build();
        let mut group = MlsGroup::new(
            &self.provider,
            &self.signer,
            &config,
            self.credential.clone(),
        )
        .map_err(|_| JsError::new("OpenMLS direct session creation"))?;
        let (_, welcome, _) = group
            .add_members(&self.provider, &self.signer, packages)
            .map_err(|_| JsError::new("OpenMLS direct invitation"))?;
        let bytes = wire(&welcome)?;
        if bytes.len() > limit {
            group
                .delete(self.provider.storage())
                .map_err(|_| JsError::new("OpenMLS discard oversized group"))?;
            return Err(JsError::new("OpenMLS Welcome size"));
        }
        group
            .merge_pending_commit(&self.provider)
            .map_err(|_| JsError::new("OpenMLS direct session activation"))?;
        self.group = Some(group);
        Ok(bytes)
    }

    fn stage_group_join(
        &self,
        wire: &[u8],
        limit: usize,
        peer: (&str, &[u8]),
        tree: Option<RatchetTreeIn>,
    ) -> Result<StagedWelcome, JsError> {
        let MlsMessageBodyIn::Welcome(welcome) = decode_bounded(wire, limit)?.extract() else {
            return Err(JsError::new("OpenMLS expected Welcome"));
        };
        let config = MlsGroupJoinConfig::builder().build();
        let staged = StagedWelcome::new_from_welcome(&self.provider, &config, welcome, tree)
            .map_err(|_| JsError::new("OpenMLS Welcome verification"))?;
        let sender = staged
            .welcome_sender()
            .map_err(|_| JsError::new("OpenMLS Welcome sender"))?;
        check_peer(
            sender.credential(),
            sender.signature_key().as_slice(),
            peer.0,
            peer.1,
        )?;
        Ok(staged)
    }

    fn complete_group_join(&mut self, staged: StagedWelcome) -> Result<(), JsError> {
        self.group = Some(
            staged
                .into_group(&self.provider)
                .map_err(|_| JsError::new("OpenMLS join"))?,
        );
        Ok(())
    }

    fn receive_application(
        &mut self,
        wire: &[u8],
        authenticate: impl FnOnce(&MlsGroup, &ProcessedMessage) -> Result<(), JsError>,
    ) -> Result<Vec<u8>, JsError> {
        let group = self
            .group
            .as_mut()
            .ok_or_else(|| JsError::new("OpenMLS missing direct session"))?;
        let protocol = decode(wire)?
            .try_into_protocol_message()
            .map_err(|_| JsError::new("OpenMLS expected protocol packet"))?;
        if protocol.content_type() != ContentType::Application {
            return Err(JsError::new("OpenMLS expected direct application packet"));
        }
        let message = group
            .process_message(&self.provider, protocol)
            .map_err(|_| JsError::new("OpenMLS direct authentication or replay"))?;
        authenticate(group, &message)?;
        let ProcessedMessageContent::ApplicationMessage(application) = message.into_content()
        else {
            return Err(JsError::new("OpenMLS expected direct application message"));
        };
        Ok(application.into_bytes())
    }
}

#[cfg(feature = "session-persistence-probe")]
#[wasm_bindgen]
impl DirectDevice {
    // Sensitive bytes for local sealing in the opt-in pilot.
    pub fn export_device_for_sealing(&self) -> Result<Vec<u8>, JsError> {
        if self.group.is_some() {
            return Err(JsError::new("OpenMLS device snapshot contains a group"));
        }
        self.export_storage(session_snapshot::MAX_DEVICE_SNAPSHOT)
    }

    pub fn restore_device(
        device_id: &str,
        signing_key: &[u8],
        opened_snapshot: &[u8],
    ) -> Result<DirectDevice, JsError> {
        if device_id.is_empty() || device_id.len() > 64 {
            return Err(JsError::new("OpenMLS invalid snapshot device"));
        }
        let provider = OpenMlsRustCrypto::default();
        session_snapshot::restore(
            opened_snapshot,
            provider.storage(),
            session_snapshot::MAX_DEVICE_SNAPSHOT,
        )?;
        let signer =
            SignatureKeyPair::read(provider.storage(), signing_key, SUITE.signature_algorithm())
                .ok_or_else(|| JsError::new("OpenMLS snapshot signing key missing"))?;
        if signer.to_public_vec().as_slice() != signing_key {
            return Err(JsError::new("OpenMLS unexpected snapshot signing key"));
        }
        Ok(Self::from_signer(device_id, provider, signer))
    }

    pub fn export_session_for_sealing(&self) -> Result<Vec<u8>, JsError> {
        let group = self
            .group
            .as_ref()
            .ok_or_else(|| JsError::new("OpenMLS missing direct session"))?;
        if group.members().count() != 2 {
            return Err(JsError::new("OpenMLS unexpected snapshot group"));
        }
        self.export_storage(session_snapshot::MAX_DIRECT_SNAPSHOT)
    }

    pub fn restore_sealed_session(
        device_id: &str,
        group_id: &[u8],
        opened_snapshot: &[u8],
    ) -> Result<DirectDevice, JsError> {
        Self::restore_group(
            device_id,
            group_id,
            opened_snapshot,
            session_snapshot::MAX_DIRECT_SNAPSHOT,
            |group| {
                if group.members().count() != 2 {
                    return Err(JsError::new("OpenMLS unexpected snapshot group"));
                }
                Ok(())
            },
        )
    }
}

#[cfg(feature = "session-persistence-probe")]
impl DirectDevice {
    fn export_storage(&self, limit: usize) -> Result<Vec<u8>, JsError> {
        self.signer
            .store(self.provider.storage())
            .map_err(|_| JsError::new("OpenMLS snapshot signing key write"))?;
        session_snapshot::export(self.provider.storage(), limit)
    }

    fn restore_group(
        device_id: &str,
        group_id: &[u8],
        opened_snapshot: &[u8],
        limit: usize,
        validate_membership: impl FnOnce(&MlsGroup) -> Result<(), JsError>,
    ) -> Result<Self, JsError> {
        if device_id.is_empty() || device_id.len() > 64 || group_id.len() != 16 {
            return Err(JsError::new("OpenMLS invalid snapshot scope"));
        }
        let provider = OpenMlsRustCrypto::default();
        session_snapshot::restore(opened_snapshot, provider.storage(), limit)?;
        let group = MlsGroup::load(provider.storage(), &GroupId::from_slice(group_id))
            .map_err(|_| JsError::new("OpenMLS snapshot group load"))?
            .ok_or_else(|| JsError::new("OpenMLS snapshot group missing"))?;
        if group.ciphersuite() != SUITE || !group.is_active() {
            return Err(JsError::new("OpenMLS unexpected snapshot group"));
        }
        validate_membership(&group)?;
        let own_leaf = group
            .own_leaf_node()
            .ok_or_else(|| JsError::new("OpenMLS snapshot local member missing"))?;
        let signer = SignatureKeyPair::read(
            provider.storage(),
            own_leaf.signature_key().as_slice(),
            SUITE.signature_algorithm(),
        )
        .ok_or_else(|| JsError::new("OpenMLS snapshot signing key missing"))?;
        check_peer(
            own_leaf.credential(),
            own_leaf.signature_key().as_slice(),
            device_id,
            &signer.to_public_vec(),
        )?;
        let credential = CredentialWithKey {
            credential: own_leaf.credential().clone(),
            signature_key: own_leaf.signature_key().clone(),
        };
        Ok(Self {
            provider,
            signer,
            credential,
            group: Some(group),
        })
    }
}
