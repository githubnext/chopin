-- A person may choose the pool for a document's work, or make it their favorite: any pool machine,
-- not one machine, so such a row names none.
ALTER TABLE machine_choices
	ALTER COLUMN machine_id DROP NOT NULL,
	ADD COLUMN pool boolean NOT NULL DEFAULT false,
	ADD CONSTRAINT machine_choices_pool CHECK ((machine_id IS NULL) = pool);
ALTER TABLE machine_favorites
	ALTER COLUMN machine_id DROP NOT NULL,
	ADD COLUMN pool boolean NOT NULL DEFAULT false,
	ADD CONSTRAINT machine_favorites_pool CHECK ((machine_id IS NULL) = pool);
