use tls_codec::Size;

use super::*;

const TREE_EXPORT_LABEL: &str = "0xDMme group tree layout v1";

/// Keep the partially processed Welcome with its tentative key until OpenMLS
/// can authenticate the complete tree. An unfinished join never installs a group.
#[wasm_bindgen]
pub struct PreparedTreeJoin {
    welcome: ProcessedWelcome,
    device_key: Vec<u8>,
    group_id: Vec<u8>,
}

#[wasm_bindgen]
impl PreparedTreeJoin {
    pub fn tree_key(&self, context: &[u8]) -> Result<Vec<u8>, JsError> {
        check_context(context)?;
        let crypto = OpenMlsRustCrypto::default();
        self.welcome
            .export_secret(crypto.crypto(), TREE_EXPORT_LABEL, context, 32)
            .map(|key| key.as_slice().to_vec())
            .map_err(|_| JsError::new("OpenMLS tree join export"))
    }
}

#[wasm_bindgen]
impl DirectDevice {
    pub fn staged_tree_key(&self, context: &[u8]) -> Result<Vec<u8>, JsError> {
        check_context(context)?;
        self.group
            .as_ref()
            .ok_or_else(missing_group)?
            .pending_commit()
            .ok_or_else(|| JsError::new("OpenMLS missing staged commit"))?
            .export_secret(self.provider.crypto(), TREE_EXPORT_LABEL, context, 32)
            .map(|key| key.as_slice().to_vec())
            .map_err(|_| JsError::new("OpenMLS staged tree key"))
    }

    pub fn current_tree_key(&self, context: &[u8]) -> Result<Vec<u8>, JsError> {
        check_context(context)?;
        self.group
            .as_ref()
            .ok_or_else(missing_group)?
            .export_secret(self.provider.crypto(), TREE_EXPORT_LABEL, context, 32)
            .map(|key| key.as_slice().to_vec())
            .map_err(|_| JsError::new("OpenMLS current tree key"))
    }

    pub fn prepare_tree_join(
        &self,
        wire: &[u8],
        group_id: &[u8],
    ) -> Result<PreparedTreeJoin, JsError> {
        if self.group.is_some() {
            return Err(JsError::new("OpenMLS device already joined"));
        }
        let MlsMessageBodyIn::Welcome(welcome) =
            decode_bounded(wire, MAX_CONVERSATION_WELCOME)?.extract()
        else {
            return Err(JsError::new("OpenMLS expected Welcome"));
        };
        let config = MlsGroupJoinConfig::builder().build();
        let processed = ProcessedWelcome::new_from_welcome(&self.provider, &config, welcome)
            .map_err(|_| JsError::new("OpenMLS tree Welcome processing"))?;
        Ok(PreparedTreeJoin {
            welcome: processed,
            device_key: self.signer.to_public_vec(),
            group_id: group_id.to_vec(),
        })
    }

    pub fn finish_tree_join(
        &mut self,
        pending: PreparedTreeJoin,
        inviter: &str,
        roster: &ConversationRoster,
        tree: &[u8],
    ) -> Result<(), JsError> {
        if self.group.is_some() || self.signer.to_public_vec() != pending.device_key {
            return Err(JsError::new("OpenMLS pending join device mismatch"));
        }
        let staged = pending
            .welcome
            .into_staged_welcome(&self.provider, Some(decode_tree(tree)?))
            .map_err(|_| JsError::new("OpenMLS Welcome verification"))?;
        if staged.group_context().ciphersuite() != SUITE
            || staged.group_context().group_id().as_slice() != pending.group_id.as_slice()
        {
            return Err(JsError::new("OpenMLS tree Welcome group mismatch"));
        }
        let sender = staged
            .welcome_sender()
            .map_err(|_| JsError::new("OpenMLS Welcome sender"))?;
        check_peer(
            sender.credential(),
            sender.signature_key().as_slice(),
            inviter,
            roster.key(inviter)?,
        )?;
        roster.verify_members(staged.members(), 2)?;
        self.complete_group_join(staged)
    }

    pub fn export_staged_ratchet_tree(&self) -> Result<Vec<u8>, JsError> {
        let group = self.group.as_ref().ok_or_else(missing_group)?;
        let tree = group
            .pending_commit()
            .ok_or_else(|| JsError::new("OpenMLS missing staged commit"))?
            .export_ratchet_tree(self.provider.crypto(), group.export_ratchet_tree())
            .map_err(|_| JsError::new("OpenMLS staged tree export"))?
            .ok_or_else(|| JsError::new("OpenMLS missing staged tree"))?;
        tree.tls_serialize_detached()
            .map_err(|_| JsError::new("OpenMLS staged tree encoding"))
    }

    pub fn join_staged_conversation(
        &mut self,
        welcome: &[u8],
        inviter: &str,
        roster: &ConversationRoster,
        tree: &[u8],
    ) -> Result<(), JsError> {
        self.join_with_tree(welcome, inviter, roster, Some(decode_tree(tree)?))
    }
}

fn check_context(context: &[u8]) -> Result<(), JsError> {
    if context.is_empty() || context.len() > 1024 {
        return Err(JsError::new("OpenMLS invalid tree export context"));
    }
    Ok(())
}

fn decode_tree(bytes: &[u8]) -> Result<RatchetTreeIn, JsError> {
    if bytes.is_empty() || bytes.len() > MAX_CONVERSATION_WELCOME {
        return Err(JsError::new("OpenMLS staged tree size"));
    }
    RatchetTreeIn::tls_deserialize_exact_bytes(bytes)
        .map_err(|_| JsError::new("OpenMLS staged tree decoding"))
}

/// Split a TLS-encoded tree at the vector prefix and each optional node.
/// Use OpenMLS for the node lengths so that the storage probe treats nodes as opaque bytes.
#[wasm_bindgen]
pub fn staged_tree_part_lengths(bytes: &[u8]) -> Result<Vec<u32>, JsError> {
    let tree = decode_tree(bytes)?;
    let mut offset = 1 << (bytes[0] >> 6);
    let mut lengths = vec![offset as u32];
    for node in tree.nodes() {
        while bytes.get(offset) == Some(&0) {
            lengths.push(1);
            offset += 1;
        }
        if bytes.get(offset) != Some(&1) {
            return Err(JsError::new("OpenMLS staged tree node offset"));
        }
        let length = 1 + node.tls_serialized_len();
        lengths.push(length as u32);
        offset += length;
    }
    if offset != bytes.len() || lengths.len() > 2 * MAX_MEMBERS {
        return Err(JsError::new("OpenMLS staged tree layout"));
    }
    Ok(lengths)
}
