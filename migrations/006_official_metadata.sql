ALTER TABLE fixture_version DROP CONSTRAINT fixture_version_origin_check;
ALTER TABLE fixture_version ADD CHECK (origin IN ('synthetic','official'));
ALTER TABLE restaurants ADD COLUMN open_hours text, ADD COLUMN price_band integer CHECK (price_band BETWEEN 1 AND 4);
ALTER TABLE dishes ADD COLUMN spice_score integer CHECK (spice_score BETWEEN 0 AND 5);
