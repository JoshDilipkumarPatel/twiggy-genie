-- Keep the dish-to-kitchen foreign key. The cart head identifies a primary
-- restaurant for backwards compatibility, while each item has its own kitchen.
ALTER TABLE cart_items DROP CONSTRAINT cart_items_user_id_restaurant_id_fkey,
  ADD FOREIGN KEY (user_id) REFERENCES carts(user_id) ON DELETE CASCADE;
ALTER TABLE orders DROP CONSTRAINT orders_user_id_confirmation_hash_key,
  ADD UNIQUE (user_id, confirmation_hash, restaurant_id);

CREATE OR REPLACE FUNCTION end_cart_share() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.restaurant_id IS NULL THEN
    DELETE FROM group_links WHERE owner_id = NEW.user_id;
  END IF;
  RETURN NEW;
END $$;
