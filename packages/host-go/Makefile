.PHONY: build test test-race vet check-cjk clean

GO ?= go
GO_TAGS := sqlite_fts5
BIN_DIR := bin
BIN_PATH := $(BIN_DIR)/gian-host

build:
	@mkdir -p $(BIN_DIR)
	$(GO) build -tags $(GO_TAGS) -o $(BIN_PATH) ./cmd/gian-host

test:
	$(GO) test -tags $(GO_TAGS) -count=1 ./...

test-race:
	$(GO) test -race -tags $(GO_TAGS) -count=1 ./...

vet:
	$(GO) vet -tags $(GO_TAGS) ./...

check-cjk:
	@python3 -c 'import os, sys; ranges = ((0x3000, 0x30ff), (0x3400, 0x4dbf), (0x4e00, 0x9fff), (0xf900, 0xfaff), (0xff00, 0xffef)); has_cjk = lambda s: any(any(lo <= ord(c) <= hi for lo, hi in ranges) for c in s); hits = []; [hits.append(f"{os.path.join(r,f)}:{i+1}") for r,_,fs in os.walk(".") for f in fs if not r.startswith("./bin") and not f.endswith(".png") for i,line in enumerate(open(os.path.join(r,f), errors="ignore")) if has_cjk(line)]; print("\n".join(hits)) if hits else print("CJK scan: 0 matches"); sys.exit(1 if hits else 0)'

clean:
	rm -rf $(BIN_DIR)
