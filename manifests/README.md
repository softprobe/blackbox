# Softprobe promotion manifests (SSOT)
#
# This directory is the **only** source of truth for Softprobe product promotion
# profiles applied to thelake (migrated here from archived `softprobe/explorer`).
# thelake itself stays generic — it hosts the promotion engine
# (`POST /v1/promotions/apply`), not Softprobe domain schemas.
#
# | File | Product surface |
# |------|-----------------|
# | [`llm-v1.yaml`](./llm-v1.yaml) | AI agent / LLM / HTTP+DB observability |
# | [`mocker-v1.yaml`](./mocker-v1.yaml) | Testing / Rolling recording + replay |
#
# ## Shared `traces` schema
#
# One thelake tenant has **one** active `telemetry_columns` spec. Softprobe
# deployments that need **both** AI o11y and testing must apply the **merge**
# committed in `config/softprobe-promotion.yaml`:
#
# ```bash
# python3 scripts/merge_telemetry_manifests.py \
#   manifests/llm-v1.yaml manifests/mocker-v1.yaml \
#   -o config/softprobe-promotion.yaml
# ```
#
# Verify byte-for-byte parity in CI:
#
# ```bash
# python3 scripts/merge_telemetry_manifests.py \
#   --check config/softprobe-promotion.yaml \
#   manifests/llm-v1.yaml manifests/mocker-v1.yaml
# ```
#
# Column prefixes are designed not to collide (`observation_*` / LLM / `db_operation`
# fields vs `record_*` / `mocker_*`). Backend Rolling SQL (`MockerLakeSql`),
# Meerkat, and Blackbox/Explorer all read the shared `traces` table after that merge.
#
# Consumers (do not fork **product** SSOT copies into thelake runtime):
# - softprobe/blackbox — embedded `config/softprobe-promotion.yaml` + CI byte-identity check
# - softprobe/backend — `MockerLakeSql` column contract
# - softprobe/meerkat — `db_operation` child-dependency attribution
# - softprobe/thelake — engine tests use **simulated subsets** under
#   `tests/fixtures/promotion/` (self-contained for CI; intentional drift from
#   this directory). Product reserved-name / full-schema gates stay here.
