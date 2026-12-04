-- Every connected machine is compute for every admitted person, placed automatically: nobody
-- shares a machine, chooses one for a document, or keeps a favorite any more.
DROP TABLE machine_choices;
DROP TABLE machine_favorites;
ALTER TABLE machines DROP COLUMN shared;
