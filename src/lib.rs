pub mod auth;
pub mod blackbox_mcp;
pub mod blackbox_ui;
pub mod cel_eval;
pub mod cli;
pub mod compare;
pub mod crypto;
pub mod domain;
pub mod extensions;
pub mod gateway;
pub mod legacy;
pub mod mcp;
pub mod mcp_jsonrpc;
pub mod mocker;
pub mod otlp_bridge;
pub mod payload_resolver;
pub mod pg_util;
pub mod replay;
pub mod replay_store;
pub mod roles;
pub mod routes;
pub mod sql;

/// Commit SHA of the embedded `thelake` (`softprobe_runtime`) compiled into this binary (G16).
pub const EMBEDDED_THELAKE_SHA: &str = env!("SOFTPROBE_EMBEDDED_THELAKE_SHA");
