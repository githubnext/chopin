-- When the server marked a pool machine draining, as its scaler or an operator asked: it takes
-- nothing new until the mark is lifted or it is retired. A restart keeps the mark.
ALTER TABLE machines ADD COLUMN draining_at timestamptz;
