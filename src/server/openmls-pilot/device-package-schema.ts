export const devicePackageSchema = `
  CREATE TABLE openmls_pilot.device_key_packages (
    account_id uuid NOT NULL,
    device_id uuid NOT NULL,
    directory text NOT NULL,
    hash text NOT NULL,
    record jsonb NOT NULL,
    PRIMARY KEY(account_id,device_id,hash),
    FOREIGN KEY(account_id,device_id) REFERENCES openmls_pilot.devices(account_id,device_id)
  );
  CREATE VIEW openmls_pilot.device_package_offers AS
    SELECT account_id,device_id,directory,hash,record,0 AS priority
    FROM openmls_pilot.device_key_packages
    UNION ALL
    SELECT account_id,device_id,record->'body'->>'directory',
      encode(sha256(convert_to(record->'body'->>'keyPackage','UTF8')),'hex'),record,1
    FROM openmls_pilot.device_bindings;
  ALTER TABLE openmls_pilot.used_key_packages
    ADD COLUMN account_id uuid,
    ADD COLUMN device_id uuid,
    ADD CHECK ((account_id IS NULL) = (device_id IS NULL));
`;
