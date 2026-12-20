//! userz: tiny peer directory.
//!
//! tracks peers we've encountered: node id, optional display name + avatar
//! blob, first/last-seen timestamps. also marks the local node as `is_self`.
//! no passwords, no sessions, no roles.
//!
//! storage is haruspex's own `PeerDirectory`/`SqlitePeerDirectory` (its
//! `peerz` table, distinct from skein's original `userz` table).

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use thiserror::Error;

use haruspex::profile::sqlite::SqlitePeerDirectory;
use haruspex::profile::PeerDirectory as _;
use haruspex::profile::PeerProfile;
use haruspex::record::Ext;

#[derive(Debug, Error)]
pub enum UserError {
    #[error("sqlx error: {0}")]
    Sqlx(#[from] sqlx::Error),

    #[error("haruspex store error: {0}")]
    Store(#[from] haruspex::error::StoreError),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerRecord {
    pub node_id: String,
    pub display_name: Option<String>,
    pub alias: Option<String>,
    pub bio: Option<String>,
    pub avatar_blake3: Option<String>,
    pub accent_color: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<Ext>,
    pub first_seen_at: i64,
    pub last_seen_at: i64,
    pub is_self: bool,
    /// true once this peer has told us (via a `FriendRequest`/`FriendAccept`
    /// with `isHub: true`) that it's a reliquary hub. sticky — set by
    /// `mark_as_hub`, never reset back to false.
    pub is_hub: bool,
}

#[derive(Clone)]
pub struct Directory {
    /// haruspex's own sqlite db (a sibling file to this crate's own,
    /// opened via `db::open_haruspex`) - this directory carries no
    /// skein-specific side data of its own, so it needs nothing else.
    haruspex_pool: SqlitePool,
}

impl Directory {
    pub fn new(haruspex_pool: SqlitePool) -> Self {
        Self { haruspex_pool }
    }

    fn peers(&self) -> SqlitePeerDirectory {
        SqlitePeerDirectory::new(self.haruspex_pool.clone())
    }

    /// upsert the local node. called once on hub startup.
    ///
    /// `display_name`, `bio`, and `avatar_blake3` are all optional and
    /// merged with COALESCE — passing `None` for a field leaves the
    /// existing value alone, so partial updates work without read-modify-write.
    pub async fn upsert_self(
        &self,
        node_id: &str,
        display_name: Option<&str>,
        bio: Option<&str>,
        avatar_blake3: Option<&str>,
    ) -> Result<(), UserError> {
        self.upsert_self_full(node_id, display_name, None, bio, avatar_blake3, None)
            .await
    }

    /// upsert the local node with all profile fields. None preserves existing.
    pub async fn upsert_self_full(
        &self,
        node_id: &str,
        display_name: Option<&str>,
        alias: Option<&str>,
        bio: Option<&str>,
        avatar_blake3: Option<&str>,
        accent_color: Option<i64>,
    ) -> Result<(), UserError> {
        self.upsert_self_full_with_ext(
            node_id,
            display_name,
            alias,
            bio,
            avatar_blake3,
            accent_color,
            None,
        )
        .await
    }

    /// upsert self fields and extensions atomically. supplied namespaces replace
    /// whole values; omitted namespaces are preserved. invalid bags return errors.
    pub async fn upsert_self_full_with_ext(
        &self,
        node_id: &str,
        display_name: Option<&str>,
        alias: Option<&str>,
        bio: Option<&str>,
        avatar_blake3: Option<&str>,
        accent_color: Option<i64>,
        ext: Option<Ext>,
    ) -> Result<(), UserError> {
        let now = now_secs();
        let profile = PeerProfile {
            node_id: node_id.to_string(),
            display_name: display_name.map(str::to_string),
            alias: alias.map(str::to_string),
            bio: bio.map(str::to_string),
            avatar_blake3: avatar_blake3.map(str::to_string),
            accent_color,
            ext,
            is_self: true,
            is_hub: false,
            first_seen: now,
            last_seen: now,
        };
        self.peers().upsert_profile(profile).await?;
        Ok(())
    }

    /// update `last_seen_at` for a peer (and insert a minimal row if new).
    pub async fn touch(&self, node_id: &str) -> Result<(), UserError> {
        let now = now_secs();
        self.peers().touch(node_id, now).await?;
        Ok(())
    }

    /// update a peer's profile (display_name + bio + avatar). any None fields
    /// are left untouched (COALESCE-based merge).
    pub async fn upsert_profile(
        &self,
        node_id: &str,
        display_name: Option<&str>,
        bio: Option<&str>,
        avatar_blake3: Option<&str>,
    ) -> Result<(), UserError> {
        self.upsert_profile_full(node_id, display_name, bio, avatar_blake3, None)
            .await
    }

    /// update a peer's profile with all optional fields, including accent
    /// color. any None fields are left untouched (COALESCE-based merge).
    pub async fn upsert_profile_full(
        &self,
        node_id: &str,
        display_name: Option<&str>,
        bio: Option<&str>,
        avatar_blake3: Option<&str>,
        accent_color: Option<i64>,
    ) -> Result<(), UserError> {
        self.upsert_profile_full_with_ext(
            node_id,
            display_name,
            bio,
            avatar_blake3,
            accent_color,
            None,
        )
        .await
    }

    /// upsert peer fields and extensions atomically using the shared directory's
    /// namespace merge and validation. None and empty bags preserve namespaces.
    pub async fn upsert_profile_full_with_ext(
        &self,
        node_id: &str,
        display_name: Option<&str>,
        bio: Option<&str>,
        avatar_blake3: Option<&str>,
        accent_color: Option<i64>,
        ext: Option<Ext>,
    ) -> Result<(), UserError> {
        let now = now_secs();
        let profile = PeerProfile {
            node_id: node_id.to_string(),
            display_name: display_name.map(str::to_string),
            alias: None,
            bio: bio.map(str::to_string),
            avatar_blake3: avatar_blake3.map(str::to_string),
            accent_color,
            ext,
            is_self: false,
            is_hub: false,
            first_seen: now,
            last_seen: now,
        };
        self.peers().upsert_profile(profile).await?;
        Ok(())
    }

    /// set the local user's free-form alias for a peer (or for self).
    /// the row must already exist (caller should `touch` first). `None`
    /// clears the alias back to unset.
    pub async fn set_alias(&self, node_id: &str, alias: Option<&str>) -> Result<(), UserError> {
        match alias {
            Some(alias) => {
                let now = now_secs();
                self.peers()
                    .upsert_profile(PeerProfile {
                        node_id: node_id.to_string(),
                        display_name: None,
                        alias: Some(alias.to_string()),
                        bio: None,
                        avatar_blake3: None,
                        accent_color: None,
                        ext: None,
                        is_self: false,
                        is_hub: false,
                        first_seen: now,
                        last_seen: now,
                    })
                    .await?;
            }
            None => self.peers().clear_alias(node_id).await?,
        }
        Ok(())
    }

    /// mark a peer as a reliquary hub. sticky — an `UPDATE ... SET is_hub = 1`
    /// is a one-way ratchet, so calling this repeatedly (or on a message that
    /// simply omits the flag, which callers should just not call this for)
    /// never resets a peer back to non-hub. inserts a minimal row first if
    /// the peer isn't known yet (mirrors `touch`'s upsert shape), so this can
    /// be called before any other profile data has arrived for the peer.
    pub async fn mark_as_hub(&self, node_id: &str) -> Result<(), UserError> {
        let now = now_secs();
        self.peers().mark_as_hub(node_id, now).await?;
        Ok(())
    }

    pub async fn get(&self, node_id: &str) -> Result<Option<PeerRecord>, UserError> {
        let profile = self.peers().get_profile(node_id).await?;
        Ok(profile.map(PeerRecord::from_profile))
    }

    /// fetch the local self row (the one with is_self = 1), if any.
    pub async fn get_self(&self) -> Result<Option<PeerRecord>, UserError> {
        let profile = self.peers().get_self().await?;
        Ok(profile.map(PeerRecord::from_profile))
    }
}

impl PeerRecord {
    fn from_profile(p: PeerProfile) -> Self {
        Self {
            node_id: p.node_id,
            display_name: p.display_name,
            alias: p.alias,
            bio: p.bio,
            avatar_blake3: p.avatar_blake3,
            accent_color: p.accent_color.unwrap_or(0),
            ext: p.ext,
            first_seen_at: p.first_seen,
            last_seen_at: p.last_seen,
            is_self: p.is_self,
            is_hub: p.is_hub,
        }
    }
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use haruspex::record::MAX_EXTRA_BYTES;
    use serde_json::json;

    const AVATAR_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const AVATAR_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    async fn make_dir() -> Directory {
        Directory::new(haruspex::testing::open_in_memory().await)
    }

    #[tokio::test]
    async fn extensions_persist_with_self_and_peer_fields_on_reread() {
        let dir = make_dir().await;
        let mut ext = Ext::new();
        ext.set("skein", json!({"widget": "opaque", "nested": [1, null]}));
        dir.upsert_self_full_with_ext(
            "self",
            Some("me"),
            Some("alias"),
            Some("bio"),
            Some(AVATAR_A),
            Some(0x123456),
            Some(ext.clone()),
        )
        .await
        .unwrap();
        dir.upsert_profile_full_with_ext(
            "peer",
            Some("alice"),
            Some("hello"),
            Some(AVATAR_B),
            Some(0xabcdef),
            Some(ext.clone()),
        )
        .await
        .unwrap();

        let reread = Directory::new(dir.haruspex_pool.clone());
        let own = reread.get_self().await.unwrap().unwrap();
        assert_eq!(own.ext, Some(ext.clone()));
        assert_eq!(own.alias.as_deref(), Some("alias"));
        assert_eq!(own.bio.as_deref(), Some("bio"));
        assert_eq!(own.avatar_blake3.as_deref(), Some(AVATAR_A));
        assert_eq!(own.accent_color, 0x123456);
        let peer = reread.get("peer").await.unwrap().unwrap();
        assert_eq!(peer.ext, Some(ext));
        assert_eq!(peer.display_name.as_deref(), Some("alice"));
        assert_eq!(peer.bio.as_deref(), Some("hello"));
        assert_eq!(peer.avatar_blake3.as_deref(), Some(AVATAR_B));
        assert_eq!(peer.accent_color, 0xabcdef);
        assert!(!peer.is_self);
    }

    #[tokio::test]
    async fn extension_merges_replace_namespaces_and_legacy_updates_preserve_them() {
        let dir = make_dir().await;
        let mut ext = Ext::new();
        ext.set("skein", json!({"old": true, "value": 1}));
        ext.set("other", json!({"keep": [null, 2]}));
        dir.upsert_self_full_with_ext(
            "self",
            Some("me"),
            None,
            Some("bio"),
            None,
            None,
            Some(ext.clone()),
        )
        .await
        .unwrap();
        let mut update = Ext::new();
        update.set("skein", json!({"value": 2}));
        update.set("third", json!(null));
        dir.upsert_profile_full_with_ext("self", Some("new"), None, None, None, Some(update))
            .await
            .unwrap();
        ext.set("skein", json!({"value": 2}));
        ext.set("third", json!(null));
        dir.upsert_profile_full_with_ext("self", None, None, None, None, Some(Ext::new()))
            .await
            .unwrap();
        dir.upsert_self("self", None, None, None).await.unwrap();
        dir.upsert_profile("self", None, None, None).await.unwrap();
        dir.touch("self").await.unwrap();
        dir.set_alias("self", Some("local")).await.unwrap();
        dir.set_alias("self", None).await.unwrap();
        dir.mark_as_hub("self").await.unwrap();
        let got = dir.get_self().await.unwrap().unwrap();
        assert_eq!(got.ext, Some(ext));
        assert_eq!(got.display_name.as_deref(), Some("new"));
        assert_eq!(got.bio.as_deref(), Some("bio"));
        assert!(got.is_hub);
    }

    #[tokio::test]
    async fn invalid_extensions_reject_field_updates_and_new_rows() {
        let dir = make_dir().await;
        let mut existing = Ext::new();
        existing.set("other", json!("x".repeat(MAX_EXTRA_BYTES / 2)));
        dir.upsert_profile_full_with_ext(
            "peer",
            Some("before"),
            None,
            None,
            None,
            Some(existing.clone()),
        )
        .await
        .unwrap();
        let before = serde_json::to_value(dir.get("peer").await.unwrap().unwrap()).unwrap();
        let dropped: Ext = serde_json::from_str("[]").unwrap();
        let mut oversized = Ext::new();
        oversized.set("skein", json!("x".repeat(MAX_EXTRA_BYTES)));
        let mut combined = Ext::new();
        combined.set("skein", json!("x".repeat(MAX_EXTRA_BYTES / 2)));
        let mut deep = Ext::new();
        deep.set("skein", json!([[[[[[[[0]]]]]]]]));
        for ext in [dropped, oversized, combined, deep] {
            assert!(matches!(
                dir.upsert_profile_full_with_ext(
                    "peer",
                    Some("after"),
                    Some("new bio"),
                    None,
                    Some(7),
                    Some(ext),
                )
                .await,
                Err(UserError::Store(_))
            ));
            assert_eq!(
                serde_json::to_value(dir.get("peer").await.unwrap().unwrap()).unwrap(),
                before
            );
        }
        let dropped: Ext = serde_json::from_str("false").unwrap();
        assert!(matches!(
            dir.upsert_self_full_with_ext(
                "new", Some("me"), None, None, None, None, Some(dropped),
            )
            .await,
            Err(UserError::Store(_))
        ));
        assert!(dir.get("new").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn malformed_persisted_extensions_are_visible_and_never_overwritten() {
        let dir = make_dir().await;
        dir.upsert_self("self", Some("before"), None, None)
            .await
            .unwrap();
        for bad in [
            "not json".to_string(),
            "[]".to_string(),
            format!(r#"{{"large":"{}"}}"#, "x".repeat(MAX_EXTRA_BYTES)),
            r#"{"deep":[[[[[[[[0]]]]]]]]}"#.to_string(),
        ] {
            sqlx::query("UPDATE peerz SET ext = ?1, last_seen = 1 WHERE node_id = 'self'")
                .bind(&bad)
                .execute(&dir.haruspex_pool)
                .await
                .unwrap();
            assert!(matches!(dir.get("self").await, Err(UserError::Store(_))));
            assert!(matches!(dir.get_self().await, Err(UserError::Store(_))));
            let mut valid = Ext::new();
            valid.set("skein", json!({"value": 1}));
            for ext in [None, Some(valid)] {
                assert!(matches!(
                    dir.upsert_self_full_with_ext(
                        "self",
                        Some("after"),
                        None,
                        None,
                        None,
                        None,
                        ext,
                    )
                    .await,
                    Err(UserError::Store(_))
                ));
                let row: (String, String, i64) = sqlx::query_as(
                    "SELECT ext, display_name, last_seen FROM peerz WHERE node_id = 'self'",
                )
                .fetch_one(&dir.haruspex_pool)
                .await
                .unwrap();
                assert_eq!(row, (bad.clone(), "before".into(), 1));
            }
        }
    }

    #[tokio::test]
    async fn record_serde_accepts_legacy_profiles_and_round_trips_extensions() {
        let dir = make_dir().await;
        dir.touch("peer").await.unwrap();
        let legacy = serde_json::to_value(dir.get("peer").await.unwrap().unwrap()).unwrap();
        assert!(legacy.get("ext").is_none());
        let mut record: PeerRecord = serde_json::from_value(legacy).unwrap();
        assert!(record.ext.is_none());
        let mut ext = Ext::new();
        ext.set("unknown", json!({"nested": [null, {"value": 1}]}));
        record.ext = Some(ext.clone());
        let encoded = serde_json::to_value(record).unwrap();
        assert_eq!(
            encoded["ext"]["unknown"],
            json!({"nested": [null, {"value": 1}]})
        );
        let decoded: PeerRecord = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded.ext, Some(ext));
    }

    #[tokio::test]
    async fn upsert_self_creates_row_marked_is_self() {
        let dir = make_dir().await;
        dir.upsert_self("node-self", Some("me"), Some("hi"), Some(AVATAR_A))
            .await
            .unwrap();

        let got = dir.get("node-self").await.unwrap().expect("present");
        assert!(got.is_self);
        assert_eq!(got.display_name.as_deref(), Some("me"));
        assert_eq!(got.bio.as_deref(), Some("hi"));
        assert_eq!(got.avatar_blake3.as_deref(), Some(AVATAR_A));
        assert_eq!(got.first_seen_at, got.last_seen_at);
    }

    #[tokio::test]
    async fn upsert_self_partial_update_preserves_existing_fields() {
        let dir = make_dir().await;
        dir.upsert_self("n", Some("name1"), Some("bio1"), Some(AVATAR_A))
            .await
            .unwrap();
        // pass None for everything except node_id; existing values must remain.
        dir.upsert_self("n", None, None, None).await.unwrap();

        let got = dir.get("n").await.unwrap().unwrap();
        assert_eq!(got.display_name.as_deref(), Some("name1"));
        assert_eq!(got.bio.as_deref(), Some("bio1"));
        assert_eq!(got.avatar_blake3.as_deref(), Some(AVATAR_A));
        assert!(got.is_self);
    }

    #[tokio::test]
    async fn data_url_avatars_round_trip_and_invalid_updates_are_atomic() {
        let dir = make_dir().await;
        let avatar = "data:image/png;base64,aA==";
        dir.upsert_self("self", Some("me"), None, Some(avatar))
            .await
            .unwrap();
        dir.upsert_profile("peer", Some("alice"), None, Some(avatar))
            .await
            .unwrap();
        assert_eq!(
            dir.get_self()
                .await
                .unwrap()
                .unwrap()
                .avatar_blake3
                .as_deref(),
            Some(avatar)
        );
        assert_eq!(
            dir.get("peer")
                .await
                .unwrap()
                .unwrap()
                .avatar_blake3
                .as_deref(),
            Some(avatar)
        );
        assert!(dir
            .upsert_profile("peer", Some("changed"), None, Some("avatar"))
            .await
            .is_err());
        let peer = dir.get("peer").await.unwrap().unwrap();
        assert_eq!(peer.display_name.as_deref(), Some("alice"));
        assert_eq!(peer.avatar_blake3.as_deref(), Some(avatar));
    }

    #[tokio::test]
    async fn empty_avatar_clears_and_partial_updates_remain_atomic() {
        let dir = make_dir().await;
        let avatar = "data:image/png;base64,aA==";
        dir.upsert_self("self", Some("me"), None, Some(avatar))
            .await
            .unwrap();
        dir.upsert_self("self", None, None, Some("")).await.unwrap();
        dir.upsert_self("self", None, Some("bio"), None)
            .await
            .unwrap();
        let own = dir.get_self().await.unwrap().unwrap();
        assert_eq!(own.avatar_blake3.as_deref(), Some(""));
        assert_eq!(own.bio.as_deref(), Some("bio"));

        dir.upsert_profile("peer", Some("alice"), None, Some(avatar))
            .await
            .unwrap();
        assert!(dir
            .upsert_profile("peer", Some("changed"), Some("bad\u{202e}"), Some(""))
            .await
            .is_err());
        let peer = dir.get("peer").await.unwrap().unwrap();
        assert_eq!(peer.display_name.as_deref(), Some("alice"));
        assert_eq!(peer.avatar_blake3.as_deref(), Some(avatar));
        dir.upsert_profile("peer", Some("bob"), None, Some(""))
            .await
            .unwrap();
        dir.upsert_profile("peer", None, Some("bio"), None)
            .await
            .unwrap();
        let peer = dir.get("peer").await.unwrap().unwrap();
        assert_eq!(peer.display_name.as_deref(), Some("bob"));
        assert_eq!(peer.bio.as_deref(), Some("bio"));
        assert_eq!(peer.avatar_blake3.as_deref(), Some(""));

        dir.upsert_profile("new", None, None, Some(""))
            .await
            .unwrap();
        assert_eq!(
            dir.get("new")
                .await
                .unwrap()
                .unwrap()
                .avatar_blake3
                .as_deref(),
            Some("")
        );
    }

    #[tokio::test]
    async fn legacy_avatar_values_survive_unrelated_updates() {
        let dir = make_dir().await;
        dir.touch("peer").await.unwrap();
        sqlx::query("UPDATE peerz SET avatar_blake3 = ? WHERE node_id = ?")
            .bind("legacy-invalid-avatar")
            .bind("peer")
            .execute(&dir.haruspex_pool)
            .await
            .unwrap();
        dir.upsert_profile("peer", Some("alice"), None, None)
            .await
            .unwrap();
        let peer = dir.get("peer").await.unwrap().unwrap();
        assert_eq!(peer.display_name.as_deref(), Some("alice"));
        assert_eq!(peer.avatar_blake3.as_deref(), Some("legacy-invalid-avatar"));
    }

    #[tokio::test]
    async fn touch_creates_minimal_peer_row() {
        let dir = make_dir().await;
        dir.touch("peer-1").await.unwrap();
        let got = dir.get("peer-1").await.unwrap().expect("present");
        assert!(!got.is_self);
        assert!(got.display_name.is_none());
        assert!(got.bio.is_none());
        assert!(got.avatar_blake3.is_none());
    }

    #[tokio::test]
    async fn touch_updates_last_seen_only() {
        let dir = make_dir().await;
        dir.touch("p").await.unwrap();
        let first = dir.get("p").await.unwrap().unwrap();
        // sleep past the 1s timestamp resolution so last_seen_at can advance.
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        dir.touch("p").await.unwrap();
        let second = dir.get("p").await.unwrap().unwrap();
        assert_eq!(first.first_seen_at, second.first_seen_at);
        assert!(second.last_seen_at >= first.last_seen_at);
    }

    #[tokio::test]
    async fn upsert_profile_writes_then_merges() {
        let dir = make_dir().await;
        dir.upsert_profile("p", Some("alice"), Some("hello"), Some(AVATAR_A))
            .await
            .unwrap();
        let after_first = dir.get("p").await.unwrap().unwrap();
        assert_eq!(after_first.display_name.as_deref(), Some("alice"));

        // overwrite display_name only; bio + avatar must be preserved.
        dir.upsert_profile("p", Some("alice2"), None, None)
            .await
            .unwrap();
        let after_second = dir.get("p").await.unwrap().unwrap();
        assert_eq!(after_second.display_name.as_deref(), Some("alice2"));
        assert_eq!(after_second.bio.as_deref(), Some("hello"));
        assert_eq!(after_second.avatar_blake3.as_deref(), Some(AVATAR_A));
        assert!(!after_second.is_self);
    }

    #[tokio::test]
    async fn accent_colors_round_trip_and_partial_updates_preserve_them() {
        let dir = make_dir().await;
        dir.upsert_self_full("self", Some("me"), None, None, None, None)
            .await
            .unwrap();
        assert_eq!(dir.get_self().await.unwrap().unwrap().accent_color, 0);

        dir.upsert_self_full("self", None, None, None, None, Some(0x1234567))
            .await
            .unwrap();
        dir.upsert_self_full("self", None, None, Some("bio"), None, None)
            .await
            .unwrap();
        assert_eq!(
            dir.get_self().await.unwrap().unwrap().accent_color,
            0x234567
        );
        dir.upsert_self_full("self", None, None, None, None, Some(0))
            .await
            .unwrap();
        assert_eq!(dir.get_self().await.unwrap().unwrap().accent_color, 0);

        dir.upsert_profile_full("peer", None, None, None, Some(0xaabbcc))
            .await
            .unwrap();
        dir.upsert_profile_full("peer", Some("alice"), None, None, None)
            .await
            .unwrap();
        assert_eq!(
            dir.get("peer").await.unwrap().unwrap().accent_color,
            0xaabbcc
        );
        dir.upsert_profile_full("peer", None, None, None, Some(0))
            .await
            .unwrap();
        assert_eq!(dir.get("peer").await.unwrap().unwrap().accent_color, 0);
    }

    #[tokio::test]
    async fn legacy_accent_values_are_read_and_invalid_values_report_errors() {
        let dir = make_dir().await;
        dir.upsert_profile("peer", Some("alice"), None, None)
            .await
            .unwrap();
        sqlx::query("UPDATE peerz SET accent_color = '##abc' WHERE node_id = 'peer'")
            .execute(&dir.haruspex_pool)
            .await
            .unwrap();
        assert_eq!(dir.get("peer").await.unwrap().unwrap().accent_color, 0xabc);

        sqlx::query("UPDATE peerz SET accent_color = 'invalid' WHERE node_id = 'peer'")
            .execute(&dir.haruspex_pool)
            .await
            .unwrap();
        assert!(matches!(dir.get("peer").await, Err(UserError::Store(_))));
        assert!(matches!(
            dir.upsert_profile("peer", Some("bob"), None, None).await,
            Err(UserError::Store(_))
        ));
        let name: String =
            sqlx::query_scalar("SELECT display_name FROM peerz WHERE node_id = 'peer'")
                .fetch_one(&dir.haruspex_pool)
                .await
                .unwrap();
        assert_eq!(name, "alice");
    }

    #[tokio::test]
    async fn get_returns_none_for_unknown_node() {
        let dir = make_dir().await;
        assert!(dir.get("ghost").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn mark_as_hub_creates_row_if_unknown() {
        let dir = make_dir().await;
        dir.mark_as_hub("hub-1").await.unwrap();
        let got = dir.get("hub-1").await.unwrap().expect("present");
        assert!(got.is_hub);
        assert!(!got.is_self);
    }

    #[tokio::test]
    async fn mark_as_hub_sets_flag_on_existing_peer_without_touching_other_fields() {
        let dir = make_dir().await;
        dir.upsert_profile("p", Some("alice"), Some("hello"), Some(AVATAR_A))
            .await
            .unwrap();
        dir.mark_as_hub("p").await.unwrap();

        let got = dir.get("p").await.unwrap().unwrap();
        assert!(got.is_hub);
        assert_eq!(got.display_name.as_deref(), Some("alice"));
        assert_eq!(got.bio.as_deref(), Some("hello"));
        assert_eq!(got.avatar_blake3.as_deref(), Some(AVATAR_A));
    }

    #[tokio::test]
    async fn mark_as_hub_is_sticky_across_subsequent_profile_updates() {
        let dir = make_dir().await;
        dir.mark_as_hub("p").await.unwrap();
        assert!(dir.get("p").await.unwrap().unwrap().is_hub);

        // a later profile update (as happens on every PeerOnline event) must
        // not reset the flag back to false.
        dir.upsert_profile("p", Some("alice"), None, None)
            .await
            .unwrap();
        assert!(dir.get("p").await.unwrap().unwrap().is_hub);

        // calling mark_as_hub again is idempotent.
        dir.mark_as_hub("p").await.unwrap();
        assert!(dir.get("p").await.unwrap().unwrap().is_hub);
    }

    #[tokio::test]
    async fn peers_default_to_not_a_hub() {
        let dir = make_dir().await;
        dir.touch("p").await.unwrap();
        assert!(!dir.get("p").await.unwrap().unwrap().is_hub);
    }
}
