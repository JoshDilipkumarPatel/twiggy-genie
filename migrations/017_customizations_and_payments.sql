-- Phase 3 backbone: per-item JSONB customizations, atomic payment snapshot on orders, and wall-clock SLA timestamp.
ALTER TABLE cart_items
  ADD COLUMN IF NOT EXISTS customizations jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS customizations jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'cod'
    CHECK (payment_method IN ('cod', 'upi_on_delivery', 'simulated_wallet')),
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'PENDING_ON_DELIVERY'
    CHECK (payment_status IN ('PENDING_ON_DELIVERY', 'COLLECTED', 'VOIDED')),
  ADD COLUMN IF NOT EXISTS paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS delivered_wall_at timestamptz;
