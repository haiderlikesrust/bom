/**
 * Idempotent schema. Every amount is NUMERIC(40,0) (lamports or token base
 * units) and is always read back as text, so no value ever passes through a
 * JS float.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS launches (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  symbol                TEXT NOT NULL,
  cluster               TEXT NOT NULL DEFAULT 'mainnet-beta',
  status                TEXT NOT NULL DEFAULT 'draft',
  halted_reason         TEXT,
  placeholder_mint      TEXT,
  pool                  TEXT,
  pool_token_vault      TEXT,
  position              TEXT,
  position_nft          TEXT,
  multisig              TEXT,
  vault                 TEXT,
  freezer               TEXT,
  real_mint             TEXT,
  deadline              TIMESTAMPTZ NOT NULL,
  target_lamports       NUMERIC(40,0) NOT NULL,
  sellout_lamports      NUMERIC(40,0) NOT NULL DEFAULT 0,
  pool_fee_bps          INTEGER NOT NULL DEFAULT 0,
  reserve_lamports      NUMERIC(40,0) NOT NULL DEFAULT 0,
  withdrawn_lamports    NUMERIC(40,0),
  withdraw_signature    TEXT,
  launch_signature      TEXT,
  launch_cost_lamports  NUMERIC(40,0),
  real_tokens_bought    NUMERIC(40,0),
  real_name             TEXT,
  real_symbol           TEXT,
  refs                  JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The buyer ledger: one row per pool swap event, straight from chain.
CREATE TABLE IF NOT EXISTS swaps (
  id                    BIGSERIAL PRIMARY KEY,
  launch_id             TEXT NOT NULL REFERENCES launches(id),
  signature             TEXT NOT NULL,
  event_index           INTEGER NOT NULL,
  slot                  BIGINT NOT NULL,
  block_time            TIMESTAMPTZ,
  wallet                TEXT NOT NULL,
  token_account         TEXT NOT NULL,
  direction             TEXT NOT NULL CHECK (direction IN ('buy','sell')),
  -- buy: SOL the buyer paid including pool fees. sell: SOL the seller received.
  sol_lamports          NUMERIC(40,0) NOT NULL,
  token_amount          NUMERIC(40,0) NOT NULL,
  lp_fee_lamports       NUMERIC(40,0) NOT NULL DEFAULT 0,
  protocol_fee_lamports NUMERIC(40,0) NOT NULL DEFAULT 0,
  referral_fee_lamports NUMERIC(40,0) NOT NULL DEFAULT 0,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (launch_id, signature, event_index)
);
CREATE INDEX IF NOT EXISTS swaps_launch_wallet ON swaps (launch_id, wallet);
CREATE INDEX IF NOT EXISTS swaps_launch_slot ON swaps (launch_id, slot);

CREATE TABLE IF NOT EXISTS token_accounts (
  launch_id       TEXT NOT NULL REFERENCES launches(id),
  address         TEXT NOT NULL,
  owner           TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'seen'
                    CHECK (state IN ('seen','freeze_submitted','frozen','thawed','exempt')),
  freeze_signature TEXT,
  first_seen_slot BIGINT,
  frozen_slot     BIGINT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (launch_id, address)
);

CREATE TABLE IF NOT EXISTS flags (
  id          BIGSERIAL PRIMARY KEY,
  launch_id   TEXT NOT NULL REFERENCES launches(id),
  kind        TEXT NOT NULL,
  wallet      TEXT NOT NULL DEFAULT '',
  signature   TEXT NOT NULL DEFAULT '',
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  resolved    BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (launch_id, kind, wallet, signature)
);

-- Every transaction any script submits, written before and after sending.
CREATE TABLE IF NOT EXISTS tx_log (
  id          BIGSERIAL PRIMARY KEY,
  launch_id   TEXT NOT NULL REFERENCES launches(id),
  kind        TEXT NOT NULL,
  signature   TEXT,
  status      TEXT NOT NULL,
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tx_log_launch ON tx_log (launch_id, id);

CREATE TABLE IF NOT EXISTS reconciliations (
  id                BIGSERIAL PRIMARY KEY,
  launch_id         TEXT NOT NULL REFERENCES launches(id),
  kind              TEXT NOT NULL,
  expected_lamports NUMERIC(40,0) NOT NULL,
  actual_lamports   NUMERIC(40,0) NOT NULL,
  diff_lamports     NUMERIC(40,0) NOT NULL,
  tolerance_lamports NUMERIC(40,0) NOT NULL,
  ok                BOOLEAN NOT NULL,
  detail            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payout_runs (
  id              BIGSERIAL PRIMARY KEY,
  launch_id       TEXT NOT NULL REFERENCES launches(id),
  kind            TEXT NOT NULL CHECK (kind IN ('refund','airdrop','surplus')),
  asset           TEXT NOT NULL,
  manifest_hash   TEXT NOT NULL,
  total_amount    NUMERIC(40,0) NOT NULL,
  item_count      INTEGER NOT NULL,
  chunk_count     INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'built'
                    CHECK (status IN ('built','proposed','executing','done','halted')),
  reconciliation_id BIGINT REFERENCES reconciliations(id),
  onchain_ref     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One live run per launch and kind: a second build must not create a second payout.
CREATE UNIQUE INDEX IF NOT EXISTS payout_runs_one_live
  ON payout_runs (launch_id, kind) WHERE status <> 'halted';

CREATE TABLE IF NOT EXISTS payout_chunks (
  run_id       BIGINT NOT NULL REFERENCES payout_runs(id),
  chunk_index  INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','submitted','confirmed')),
  signature    TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS payout_items (
  id           BIGSERIAL PRIMARY KEY,
  run_id       BIGINT NOT NULL REFERENCES payout_runs(id),
  seq          INTEGER NOT NULL,
  chunk_index  INTEGER NOT NULL,
  wallet       TEXT NOT NULL,
  amount       NUMERIC(40,0) NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','confirmed','manual')),
  signature    TEXT,
  UNIQUE (run_id, wallet),
  UNIQUE (run_id, seq)
);

-- What a creator entered on the launch page. The real coin's pump.fun metadata is served from these.
ALTER TABLE launches ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE launches ADD COLUMN IF NOT EXISTS website TEXT;
ALTER TABLE launches ADD COLUMN IF NOT EXISTS x_url TEXT;
ALTER TABLE launches ADD COLUMN IF NOT EXISTS image_id TEXT;
ALTER TABLE launches ADD COLUMN IF NOT EXISTS creator TEXT;

-- Uploaded coin images, keyed by a hash of their bytes. They live here, not on a third-party pinning service.
CREATE TABLE IF NOT EXISTS images (
  id          TEXT PRIMARY KEY,
  mime        TEXT NOT NULL,
  bytes       BYTEA NOT NULL,
  size        INTEGER NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The hot wallet that owns a throw's liquidity and pays it out. (multisig and vault are no longer written.)
ALTER TABLE launches ADD COLUMN IF NOT EXISTS treasury TEXT;
-- A payout transaction's expiry, stored with its signature before it is sent: what lets a hot wallet pay at most once.
ALTER TABLE payout_chunks ADD COLUMN IF NOT EXISTS last_valid_block_height BIGINT;

-- Which process currently holds a job that must only run once at a time (the settler).
CREATE TABLE IF NOT EXISTS leases (
  name        TEXT PRIMARY KEY,
  holder      TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS watcher_cursor (
  launch_id      TEXT PRIMARY KEY REFERENCES launches(id),
  last_signature TEXT,
  last_slot      BIGINT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Placeholder tokens each wallet still held when the pool was withdrawn (launches.refs.heldAt says when).
-- A wallet is never paid for more than it held then, whatever the swap ledger says it bought.
CREATE TABLE IF NOT EXISTS holdings (
  launch_id TEXT NOT NULL REFERENCES launches(id),
  wallet    TEXT NOT NULL,
  tokens    NUMERIC(40,0) NOT NULL,
  PRIMARY KEY (launch_id, wallet)
);
`;
