//! POS 核心邏輯，與介面無關，可被桌面版、行動版或其他工具共用。

pub mod boxes;
pub mod calc;
pub mod error;
pub mod export;
pub mod model;
mod seed;
pub mod store;

pub use error::{PosError, Result};
pub use model::*;
pub use store::Store;
