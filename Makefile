IMAGE ?= softprobe/blackbox:local
STORAGE_MODE ?= all

HOST_OS := $(shell uname -s | tr A-Z a-z)
HOST_ARCH := $(shell uname -m | sed -e s/x86_64/amd64/ -e s/aarch64/arm64/)
BUNDLE := dist/blackbox/blackbox-$(HOST_OS)-$(HOST_ARCH).tar.gz

.PHONY: bundle image test e2e
bundle:
	./scripts/build-blackbox-bundle.sh

dist/image/bin/blackbox: bundle
	mkdir -p dist/image
	tar -xzf "$(BUNDLE)" -C dist/image

image: dist/image/bin/blackbox
	docker build -t "$(IMAGE)" .

test: dist/image/bin/blackbox
	DUCKDB_DOWNLOAD_LIB=1 cargo clippy --locked --all-targets -- -D warnings
	DUCKLAKE_EXTENSION_PATH="$(CURDIR)/dist/image/lib/ducklake.duckdb_extension" \
	LD_LIBRARY_PATH="$(CURDIR)/dist/image/lib" DYLD_LIBRARY_PATH="$(CURDIR)/dist/image/lib" \
	DUCKDB_DOWNLOAD_LIB=1 cargo test --locked -- --test-threads=1

e2e: $(if $(BLACKBOX_IMAGE),,image)
	BLACKBOX_IMAGE="$(or $(BLACKBOX_IMAGE),$(IMAGE))" uv run --no-project --with-requirements e2e/requirements.txt pytest -v e2e --storage-mode="$(STORAGE_MODE)"

.PHONY: test-arex
test-arex: dist/image/bin/blackbox
	DUCKLAKE_EXTENSION_PATH="$(CURDIR)/dist/image/lib/ducklake.duckdb_extension" \
	LD_LIBRARY_PATH="$(CURDIR)/dist/image/lib" DYLD_LIBRARY_PATH="$(CURDIR)/dist/image/lib" \
	DUCKDB_DOWNLOAD_LIB=1 ./scripts/test-arex.sh
