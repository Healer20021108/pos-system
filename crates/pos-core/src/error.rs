use thiserror::Error;

/// 錯誤訊息直接顯示給門市人員，因此使用中文並說明該怎麼處理。
#[derive(Debug, Error)]
pub enum PosError {
    #[error("{0}")]
    Invalid(String),
    #[error("找不到{0}")]
    NotFound(String),
    #[error("資料庫錯誤：{0}")]
    Db(#[from] rusqlite::Error),
    #[error("資料格式錯誤：{0}")]
    Json(#[from] serde_json::Error),
}

impl PosError {
    pub fn invalid(msg: impl Into<String>) -> Self {
        PosError::Invalid(msg.into())
    }
}

pub type Result<T> = std::result::Result<T, PosError>;
