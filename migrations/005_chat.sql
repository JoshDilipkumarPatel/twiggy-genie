-- One conversation per member. Keep twelve recent exchanges. Approval data
-- is an authenticated ciphertext that only the originating session can open.
CREATE TABLE genie_chats (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  messages jsonb NOT NULL CHECK (jsonb_array_length(messages) <= 24),
  pending bytea,
  last_order jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
