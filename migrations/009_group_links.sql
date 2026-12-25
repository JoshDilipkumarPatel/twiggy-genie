CREATE TABLE group_links (
  owner_id uuid PRIMARY KEY REFERENCES carts(user_id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  restaurant_id text NOT NULL REFERENCES restaurants,
  policy_version integer NOT NULL,
  expires_at timestamptz NOT NULL
);

-- Do not let a link follow the owner into a later order at the same kitchen.
CREATE FUNCTION end_cart_share() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.restaurant_id IS DISTINCT FROM NEW.restaurant_id THEN
    DELETE FROM group_links WHERE owner_id = NEW.user_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER end_cart_share AFTER UPDATE OF restaurant_id ON carts
FOR EACH ROW EXECUTE FUNCTION end_cart_share();
