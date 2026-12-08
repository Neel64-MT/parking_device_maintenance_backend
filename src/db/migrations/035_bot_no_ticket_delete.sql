-- Bot must not delete anything (web roles keep their delete flags).
UPDATE role_permissions rp
SET can_delete = FALSE
FROM roles r
WHERE rp.role_id = r.id
  AND r.name = 'Bot';

UPDATE roles
SET note = 'API-only WhatsApp bot: raise, update and close tickets city-wide; read activity reports. Cannot delete. Not field staff.'
WHERE name = 'Bot';
