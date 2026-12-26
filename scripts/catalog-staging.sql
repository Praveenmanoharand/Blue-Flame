-- Isolated staging schema only. Never point this script at the production database.
CREATE SCHEMA pc_catalog_v4_staging;
REVOKE ALL ON SCHEMA pc_catalog_v4_staging FROM PUBLIC;
CREATE TABLE pc_catalog_v4_staging.events (
 owner_id text NOT NULL, event_id text NOT NULL, record jsonb NOT NULL,
 PRIMARY KEY(owner_id,event_id), UNIQUE(event_id)
);
CREATE TABLE pc_catalog_v4_staging.photos (
 owner_id text NOT NULL, event_id text NOT NULL, photo_id text NOT NULL, record jsonb NOT NULL,
 PRIMARY KEY(owner_id,event_id,photo_id), UNIQUE(photo_id),
 FOREIGN KEY(owner_id,event_id) REFERENCES pc_catalog_v4_staging.events(owner_id,event_id) ON DELETE CASCADE
);
CREATE TABLE pc_catalog_v4_staging.faces (
 owner_id text NOT NULL,event_id text NOT NULL,photo_id text NOT NULL,face_index integer NOT NULL CHECK(face_index>=0),
 descriptor bytea NOT NULL CHECK(octet_length(descriptor)=512),
 PRIMARY KEY(owner_id,event_id,photo_id,face_index),
 FOREIGN KEY(owner_id,event_id,photo_id) REFERENCES pc_catalog_v4_staging.photos(owner_id,event_id,photo_id) ON DELETE CASCADE
);
CREATE INDEX pc_stage_event_photos_idx ON pc_catalog_v4_staging.photos(event_id,photo_id);
CREATE INDEX pc_stage_event_faces_idx ON pc_catalog_v4_staging.faces(event_id,photo_id,face_index);
REVOKE ALL ON ALL TABLES IN SCHEMA pc_catalog_v4_staging FROM PUBLIC;
