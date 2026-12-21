//! Explicit legacy compatibility shims quarantined for scheduled Wave 1 / Wave 2
//! deletion per Spec B §6.1 & §7.1–§7.2 (`SB-P0-03`).

/// Wave 1 deletion target (`PR-CLEANUP-1`): legacy agent flat JSON logs & `X-Sp-Log-Batch`.
pub mod otlp_logs_compat;

/// Wave 2 deletion target (`PR-CLEANUP-2`): legacy Base64 Servlet/wrapper body unwrapping
/// and legacy dotted/Base64 OTLP trace mocker attribute normalization.
pub mod otlp_trace_b64_compat;
