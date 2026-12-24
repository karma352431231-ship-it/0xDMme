use std::collections::{BTreeMap, BTreeSet};

use super::*;

#[cfg(feature = "group-capacity-probe")]
mod staged;

const SIGNING_KEY_BYTES: usize = 1312;
#[cfg(not(feature = "group-capacity-probe"))]
const MAX_MEMBERS: usize = 64;
#[cfg(feature = "group-capacity-probe")]
const MAX_MEMBERS: usize = 200 * 32;
#[cfg(not(feature = "group-capacity-probe"))]
const MAX_CONVERSATION_WELCOME: usize = 768 * 1024;
#[cfg(feature = "group-capacity-probe")]
const MAX_CONVERSATION_WELCOME: usize = 64 * 1024 * 1024;

struct RosterDevice {
    signing_key: Vec<u8>,
    package: Option<Vec<u8>>,
}

/// A local copy of the device roster verified by the application.
#[wasm_bindgen]
pub struct ConversationRoster(BTreeMap<String, RosterDevice>);

#[wasm_bindgen]
impl ConversationRoster {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(BTreeMap::new())
    }

    pub fn add_device(&mut self, id: &str, signing_key: &[u8]) -> Result<(), JsError> {
        if id.is_empty() || id.len() > 64 || signing_key.len() != SIGNING_KEY_BYTES {
            return Err(JsError::new("OpenMLS invalid roster device"));
        }
        if self.0.len() >= MAX_MEMBERS
            || self.0.contains_key(id)
            || self
                .0
                .values()
                .any(|device| device.signing_key == signing_key)
        {
            return Err(JsError::new("OpenMLS duplicate or oversized roster"));
        }
        self.0.insert(
            id.to_owned(),
            RosterDevice {
                signing_key: signing_key.to_vec(),
                package: None,
            },
        );
        Ok(())
    }

    pub fn set_key_package(&mut self, id: &str, package: &[u8]) -> Result<(), JsError> {
        let device = self
            .0
            .get_mut(id)
            .ok_or_else(|| JsError::new("OpenMLS unknown roster device"))?;
        if package.is_empty() || package.len() > MAX_PACKET || device.package.is_some() {
            return Err(JsError::new("OpenMLS invalid roster key package"));
        }
        device.package = Some(package.to_vec());
        Ok(())
    }
}

impl ConversationRoster {
    fn key(&self, id: &str) -> Result<&[u8], JsError> {
        self.0
            .get(id)
            .map(|device| device.signing_key.as_slice())
            .ok_or_else(|| JsError::new("OpenMLS unknown roster device"))
    }

    fn verify_members(
        &self,
        members: impl Iterator<Item = Member>,
        minimum: usize,
    ) -> Result<(), JsError> {
        let mut seen = BTreeSet::new();
        for member in members {
            let basic = BasicCredential::try_from(member.credential.clone())
                .map_err(|_| JsError::new("OpenMLS unexpected roster credential"))?;
            let id = std::str::from_utf8(basic.identity())
                .map_err(|_| JsError::new("OpenMLS invalid roster identity"))?;
            check_peer(&member.credential, &member.signature_key, id, self.key(id)?)?;
            if !seen.insert(id.to_owned()) {
                return Err(JsError::new("OpenMLS duplicate conversation member"));
            }
        }
        if seen.len() != self.0.len() || seen.len() < minimum {
            return Err(JsError::new("OpenMLS incomplete conversation roster"));
        }
        Ok(())
    }
}

#[wasm_bindgen]
impl DirectDevice {
    pub fn accepts_conversation_package(&self, package: &[u8], id: &str, key: &[u8]) -> bool {
        self.verify_package(package, id, key).is_ok()
    }

    pub fn start_conversation(
        &mut self,
        id: &str,
        roster: &ConversationRoster,
    ) -> Result<Vec<u8>, JsError> {
        if self.group.is_some() || roster.0.len() < 2 {
            return Err(JsError::new("OpenMLS cannot start this conversation"));
        }
        check_peer(
            &self.credential.credential,
            self.credential.signature_key.as_slice(),
            id,
            roster.key(id)?,
        )?;
        let packages = roster
            .0
            .iter()
            .filter(|(peer, _)| peer.as_str() != id)
            .map(|(peer, device)| {
                let package = device
                    .package
                    .as_deref()
                    .ok_or_else(|| JsError::new("OpenMLS roster key package missing"))?;
                self.verify_package(package, peer, &device.signing_key)
            })
            .collect::<Result<Vec<_>, _>>()?;
        self.start_group(&packages, MAX_CONVERSATION_WELCOME)
    }

    pub fn join_conversation(
        &mut self,
        wire: &[u8],
        inviter: &str,
        roster: &ConversationRoster,
    ) -> Result<(), JsError> {
        self.join_with_tree(wire, inviter, roster, None)
    }
}

impl DirectDevice {
    fn join_with_tree(
        &mut self,
        wire: &[u8],
        inviter: &str,
        roster: &ConversationRoster,
        tree: Option<RatchetTreeIn>,
    ) -> Result<(), JsError> {
        if self.group.is_some() {
            return Err(JsError::new("OpenMLS device already joined"));
        }
        let staged = self.stage_group_join(
            wire,
            MAX_CONVERSATION_WELCOME,
            (inviter, roster.key(inviter)?),
            tree,
        )?;
        if staged.group_context().ciphersuite() != SUITE {
            return Err(JsError::new("OpenMLS unexpected conversation suite"));
        }
        roster.verify_members(staged.members(), 2)?;
        self.complete_group_join(staged)
    }
}

#[wasm_bindgen]
impl DirectDevice {
    /// Retire the expected group while keeping this device's identity and KeyPackages.
    pub fn retire_conversation(&mut self, expected_group_id: &[u8]) -> Result<(), JsError> {
        let group = self
            .group
            .as_mut()
            .filter(|group| group.group_id().as_slice() == expected_group_id)
            .ok_or_else(|| JsError::new("OpenMLS group changed before retirement"))?;
        group
            .delete(self.provider.storage())
            .map_err(|_| JsError::new("OpenMLS group retirement failed"))?;
        self.group = None;
        Ok(())
    }

    pub fn receive_from(&mut self, wire: &[u8], id: &str, key: &[u8]) -> Result<Vec<u8>, JsError> {
        self.receive_application(wire, |group, message| {
            let Sender::Member(index) = message.sender() else {
                return Err(JsError::new("OpenMLS unexpected application sender"));
            };
            let sender = group
                .member_at(*index)
                .ok_or_else(|| JsError::new("OpenMLS application sender missing"))?;
            check_peer(message.credential(), &sender.signature_key, id, key)
        })
    }
}

#[cfg(feature = "session-persistence-probe")]
fn checkpoint_roster_minimum() -> usize {
    // A staged group can be saved before the first Welcome is accepted or
    // after the last other member is removed. Direct openings still require
    // at least two devices at their own start and join entry points.
    if cfg!(feature = "group-capacity-probe") {
        1
    } else {
        2
    }
}

#[cfg(feature = "session-persistence-probe")]
#[wasm_bindgen]
impl DirectDevice {
    pub fn export_conversation_for_sealing(
        &self,
        roster: &ConversationRoster,
    ) -> Result<Vec<u8>, JsError> {
        let group = self
            .group
            .as_ref()
            .ok_or_else(|| JsError::new("OpenMLS missing direct session"))?;
        roster.verify_members(group.members(), checkpoint_roster_minimum())?;
        self.export_storage(session_snapshot::MAX_CONVERSATION_SNAPSHOT)
    }

    pub fn restore_conversation(
        device_id: &str,
        group_id: &[u8],
        opened_snapshot: &[u8],
        roster: &ConversationRoster,
    ) -> Result<DirectDevice, JsError> {
        Self::restore_group(
            device_id,
            group_id,
            opened_snapshot,
            session_snapshot::MAX_CONVERSATION_SNAPSHOT,
            |group| roster.verify_members(group.members(), checkpoint_roster_minimum()),
        )
    }
}
