use super::*;

mod tree;

const MAX_BATCH_DEVICES: usize = 256;

#[wasm_bindgen]
pub struct StagedAdmission {
    commit: Vec<u8>,
    welcome: Vec<u8>,
}

#[wasm_bindgen]
impl StagedAdmission {
    pub fn take_commit(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.commit)
    }

    pub fn take_welcome(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.welcome)
    }
}

#[wasm_bindgen]
impl DirectDevice {
    pub fn initialize_staged_conversation(
        &mut self,
        embedded_tree: Option<bool>,
    ) -> Result<(), JsError> {
        if self.group.is_some() {
            return Err(JsError::new("OpenMLS device already joined"));
        }
        let config = MlsGroupCreateConfig::builder()
            .ciphersuite(SUITE)
            .use_ratchet_tree_extension(embedded_tree.unwrap_or(true))
            .build();
        self.group = Some(
            MlsGroup::new(
                &self.provider,
                &self.signer,
                &config,
                self.credential.clone(),
            )
            .map_err(|_| JsError::new("OpenMLS staged group creation"))?,
        );
        Ok(())
    }

    pub fn stage_admission(
        &mut self,
        additions: &ConversationRoster,
    ) -> Result<StagedAdmission, JsError> {
        if additions.0.is_empty() || additions.0.len() > MAX_BATCH_DEVICES {
            return Err(JsError::new("OpenMLS admission batch size"));
        }
        let packages = additions
            .0
            .iter()
            .map(|(id, device)| {
                let package = device
                    .package
                    .as_deref()
                    .ok_or_else(|| JsError::new("OpenMLS admission package missing"))?;
                self.verify_package(package, id, &device.signing_key)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let group = self.group.as_mut().ok_or_else(missing_group)?;
        if group.members().count() + packages.len() > MAX_MEMBERS {
            return Err(JsError::new("OpenMLS staged group capacity"));
        }
        let (commit, welcome, _) = group
            .add_members(&self.provider, &self.signer, &packages)
            .map_err(|_| JsError::new("OpenMLS staged admission"))?;
        Ok(StagedAdmission {
            commit: wire(&commit)?,
            welcome: wire(&welcome)?,
        })
    }

    pub fn stage_removal(&mut self, removals: &ConversationRoster) -> Result<Vec<u8>, JsError> {
        let group = self.group.as_mut().ok_or_else(missing_group)?;
        let mut indices = Vec::new();
        for member in group.members() {
            let id = identity(&member.credential)?;
            if let Some(device) = removals.0.get(&id) {
                check_peer(
                    &member.credential,
                    &member.signature_key,
                    &id,
                    &device.signing_key,
                )?;
                indices.push(member.index);
            }
        }
        if indices.is_empty() || indices.len() != removals.0.len() {
            return Err(JsError::new("OpenMLS removal roster mismatch"));
        }
        let (commit, _, _) = group
            .remove_members(&self.provider, &self.signer, &indices)
            .map_err(|_| JsError::new("OpenMLS staged removal"))?;
        wire(&commit)
    }

    pub fn stage_directory_update(&mut self) -> Result<Vec<u8>, JsError> {
        let group = self.group.as_mut().ok_or_else(missing_group)?;
        let commit = group
            .commit_builder()
            .consume_proposal_store(false)
            .force_self_update(true)
            .load_psks(self.provider.storage())
            .map_err(|_| JsError::new("OpenMLS directory update PSKs"))?
            .build(
                self.provider.rand(),
                self.provider.crypto(),
                &self.signer,
                |_| true,
            )
            .map_err(|_| JsError::new("OpenMLS directory update commit"))?
            .stage_commit(&self.provider)
            .map_err(|_| JsError::new("OpenMLS staged directory update"))?;
        wire(commit.commit())
    }

    /// Discard only after the publication service has definitively rejected
    /// the pending stage and confirmed that it never became a group commit.
    pub fn discard_staged_change(&mut self) -> Result<(), JsError> {
        self.group
            .as_mut()
            .ok_or_else(missing_group)?
            .clear_pending_commit(self.provider.storage())
            .map_err(|_| JsError::new("OpenMLS discard staged change"))
    }

    pub fn accept_staged_change(&mut self) -> Result<(), JsError> {
        self.group
            .as_mut()
            .ok_or_else(missing_group)?
            .merge_pending_commit(&self.provider)
            .map_err(|_| JsError::new("OpenMLS accept staged change"))
    }

    pub fn apply_staged_change(
        &mut self,
        wire: &[u8],
        inviter: &str,
        inviter_key: &[u8],
        additions: &ConversationRoster,
        removals: &ConversationRoster,
    ) -> Result<(), JsError> {
        let group = self.group.as_mut().ok_or_else(missing_group)?;
        let protocol = decode_bounded(wire, MAX_CONVERSATION_WELCOME)?
            .try_into_protocol_message()
            .map_err(|_| JsError::new("OpenMLS expected membership packet"))?;
        if protocol.content_type() != ContentType::Commit {
            return Err(JsError::new("OpenMLS expected membership commit"));
        }
        let message = group
            .process_message(&self.provider, protocol)
            .map_err(|_| JsError::new("OpenMLS membership authentication or order"))?;
        let Sender::Member(index) = message.sender() else {
            return Err(JsError::new("OpenMLS unexpected membership sender"));
        };
        let sender = group
            .member_at(*index)
            .ok_or_else(|| JsError::new("OpenMLS membership sender missing"))?;
        check_peer(
            message.credential(),
            &sender.signature_key,
            inviter,
            inviter_key,
        )?;
        let ProcessedMessageContent::StagedCommitMessage(staged) = message.into_content() else {
            return Err(JsError::new("OpenMLS expected staged membership"));
        };
        verify_changes(group, &staged, additions, removals)?;
        group
            .merge_staged_commit(&self.provider, *staged)
            .map_err(|_| JsError::new("OpenMLS merge membership"))
    }
}

fn missing_group() -> JsError {
    JsError::new("OpenMLS missing staged group")
}

fn identity(credential: &Credential) -> Result<String, JsError> {
    let basic = BasicCredential::try_from(credential.clone())
        .map_err(|_| JsError::new("OpenMLS invalid membership credential"))?;
    String::from_utf8(basic.identity().to_vec())
        .map_err(|_| JsError::new("OpenMLS invalid membership identity"))
}

fn verify_device(
    roster: &ConversationRoster,
    seen: &mut BTreeSet<String>,
    credential: &Credential,
    signature_key: &[u8],
) -> Result<(), JsError> {
    let id = identity(credential)?;
    check_peer(credential, signature_key, &id, roster.key(&id)?)?;
    if !seen.insert(id) {
        return Err(JsError::new("OpenMLS duplicate membership change"));
    }
    Ok(())
}

fn verify_changes(
    group: &MlsGroup,
    staged: &StagedCommit,
    additions: &ConversationRoster,
    removals: &ConversationRoster,
) -> Result<(), JsError> {
    let mut added = BTreeSet::new();
    for proposal in staged.add_proposals() {
        let leaf = proposal.add_proposal().key_package().leaf_node();
        verify_device(
            additions,
            &mut added,
            leaf.credential(),
            leaf.signature_key().as_slice(),
        )?;
    }
    let mut removed = BTreeSet::new();
    for proposal in staged.remove_proposals() {
        let member = group
            .member_at(proposal.remove_proposal().removed())
            .ok_or_else(|| JsError::new("OpenMLS removal member missing"))?;
        verify_device(
            removals,
            &mut removed,
            &member.credential,
            &member.signature_key,
        )?;
    }
    if added.len() != additions.0.len()
        || removed.len() != removals.0.len()
        || staged.queued_proposals().count() != added.len() + removed.len()
    {
        return Err(JsError::new(
            "OpenMLS membership changes differ from the authorized list",
        ));
    }
    Ok(())
}
