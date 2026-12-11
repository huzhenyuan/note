use crate::workspace::Result;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

#[cfg(windows)]
pub const AUTH_NAME: &str = "Windows Hello";
#[cfg(target_os = "macos")]
pub const AUTH_NAME: &str = "Touch ID / Mac 密码";
#[cfg(not(any(windows, target_os = "macos")))]
pub const AUTH_NAME: &str = "本机验证";

#[derive(Default)]
pub struct Access(Mutex<State>);

#[derive(Default)]
struct State {
    generation: u64,
    activity: Option<Instant>,
    notified: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locking_invalidates_previous_verification() {
        let access = Access::default();
        let before = access.generation();
        assert!(access.require(before).is_err());
        access.login(before).unwrap();
        assert!(access.require(before).is_ok());
        assert!(!access.lock_if_idle(Duration::from_secs(60)));
        assert!(access.lock_if_idle(Duration::ZERO));
        assert!(access.login(before).is_err());
        access.login(access.generation()).unwrap();
        assert!(access.lock());
        assert!(!access.active());
    }
}

impl Access {
    pub fn generation(&self) -> u64 {
        self.0.lock().unwrap().generation
    }

    pub fn login(&self, generation: u64) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        if state.generation != generation {
            return Err("验证期间 Note 已锁定，请重新登录。".into());
        }
        state.activity = Some(Instant::now());
        state.notified = false;
        Ok(())
    }

    pub fn require(&self, generation: u64) -> Result<()> {
        let state = self.0.lock().unwrap();
        if state.generation != generation || state.activity.is_none() {
            return Err(format!("请先通过 {AUTH_NAME} 登录 Note。"));
        }
        Ok(())
    }

    pub fn active(&self) -> bool {
        self.0.lock().unwrap().activity.is_some()
    }

    pub fn touch(&self) {
        let mut state = self.0.lock().unwrap();
        if let Some(activity) = &mut state.activity {
            *activity = Instant::now();
            state.notified = false;
        }
    }

    pub fn lock(&self) -> bool {
        let mut state = self.0.lock().unwrap();
        state.generation = state.generation.wrapping_add(1);
        state.activity.take().is_some()
    }

    pub fn lock_if_idle(&self, timeout: Duration) -> bool {
        let mut state = self.0.lock().unwrap();
        if state
            .activity
            .is_some_and(|activity| activity.elapsed() >= timeout)
        {
            state.generation = state.generation.wrapping_add(1);
            state.activity = None;
            return true;
        }
        false
    }

    pub fn notify_before_idle_lock(&self, after: Duration) -> bool {
        let mut state = self.0.lock().unwrap();
        if !state.notified
            && state
                .activity
                .is_some_and(|activity| activity.elapsed() >= after)
        {
            state.notified = true;
            return true;
        }
        false
    }
}
