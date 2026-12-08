use crate::models::PersistedState;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub struct StatePersistence {
    data_dir: PathBuf,
    state_file: PathBuf,
    tmp_file: PathBuf,
    bak_file: PathBuf,
    notes_dir: PathBuf,
    last_backup_ms: u64,
}

impl StatePersistence {
    pub fn new(data_dir: PathBuf) -> Self {
        let state_file = data_dir.join("room-state.json");
        let tmp_file = data_dir.join("room-state.json.tmp");
        let bak_file = data_dir.join("room-state.json.bak");
        let notes_dir = data_dir.join("meeting-notes");
        Self {
            data_dir,
            state_file,
            tmp_file,
            bak_file,
            notes_dir,
            last_backup_ms: 0,
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn notes_dir(&self) -> &Path {
        &self.notes_dir
    }

    pub fn load_state(&self) -> Option<PersistedState> {
        for file in [&self.state_file, &self.bak_file] {
            if !file.exists() {
                continue;
            }
            match fs::read_to_string(file) {
                Ok(raw) => match serde_json::from_str::<PersistedState>(&raw) {
                    Ok(mut parsed) => {
                        for t in &mut parsed.tasks {
                            t.running = Some(false);
                        }
                        for a in &mut parsed.assignments {
                            if a.status == crate::models::DelegationStatus::Running {
                                a.status = crate::models::DelegationStatus::Failed;
                                a.error_detail = Some("Server restarted mid-execution".into());
                                a.updated_at = chrono::Utc::now().to_rfc3339();
                            }
                        }
                        if let Some(ref mut m) = parsed.meeting {
                            if !m.id.is_empty() {
                                let mut archived = m.clone();
                                archived.active = false;
                                archived.roundtable_running = Some(false);
                                archived.active_speaker_id = None;
                                archived.pending_replies = Some(Vec::new());
                                if archived.ended_at.is_none() {
                                    archived.ended_at = Some(chrono::Utc::now().to_rfc3339());
                                }
                                let aid = archived.id.clone();
                                let mut next_hist = vec![archived];
                                next_hist.extend(
                                    parsed
                                        .meeting_history
                                        .into_iter()
                                        .filter(|x| x.id != aid),
                                );
                                next_hist.truncate(30);
                                parsed.meeting_history = next_hist;
                            }
                            parsed.meeting = None;
                        }
                        if parsed.assignments.len() > 100 {
                            parsed.assignments.truncate(100);
                        }
                        return Some(parsed);
                    }
                    Err(_) => {
                        let ts = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.as_millis())
                            .unwrap_or(0);
                        let corrupt = self.data_dir.join(format!(
                            "{}.corrupt-{}",
                            file.file_name().and_then(|s| s.to_str()).unwrap_or("state"),
                            ts
                        ));
                        let _ = fs::copy(file, corrupt);
                    }
                },
                Err(_) => continue,
            }
        }
        None
    }

    pub fn save_state(&mut self, state: &PersistedState) -> Result<(), String> {
        fs::create_dir_all(&self.data_dir)
            .map_err(|e| format!("Failed to create data dir: {}", e))?;
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        if now_ms.saturating_sub(self.last_backup_ms) > 60_000 && self.state_file.exists() {
            self.last_backup_ms = now_ms;
            let _ = fs::copy(&self.state_file, &self.bak_file);
        }
        let serialized = serde_json::to_string(state)
            .map_err(|e| format!("Failed to serialize persisted state: {}", e))?;
        fs::write(&self.tmp_file, serialized)
            .map_err(|e| format!("Failed to write temp state file: {}", e))?;
        fs::rename(&self.tmp_file, &self.state_file)
            .map_err(|e| format!("Failed to atomically replace state file: {}", e))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_save_and_corrupt_bak_recovery() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let mut p = StatePersistence::new(tmp.path().to_path_buf());
        let mut st = PersistedState {
            version: Some(2),
            director_name: Some("Alice".into()),
            ..Default::default()
        };
        p.save_state(&st).expect("first save");
        assert!(p.state_file.exists());

        p.last_backup_ms = 0;
        st.director_name = Some("Bob".into());
        p.save_state(&st).expect("second save creates .bak");
        assert!(p.bak_file.exists());

        // Corrupt primary file; loader must recover from .bak
        fs::write(&p.state_file, "{bad json").expect("corrupt primary");
        let recovered = p.load_state().expect("recovered from bak");
        assert_eq!(recovered.director_name.as_deref(), Some("Alice"));
    }
}
