CREATE TABLE delivery_photos (
  order_id uuid PRIMARY KEY REFERENCES orders(order_id) ON DELETE CASCADE,
  photo text NOT NULL CHECK (length(photo) <= 28000)
);
