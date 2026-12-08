-- Bot role: API-only WhatsApp bot (raise/update/close tickets, read reports). Cannot delete.
INSERT INTO roles (name, scope, note)
SELECT 'Bot', 'all_roads',
  'API-only WhatsApp bot: raise, update and close tickets city-wide; read activity reports. Cannot delete. Not field staff.'
WHERE NOT EXISTS (SELECT 1 FROM roles WHERE name = 'Bot');

INSERT INTO role_permissions (role_id, screen, can_view, can_create, can_edit, can_assign, can_close, can_delete)
SELECT r.id, t.screen, t.can_view, t.can_create, t.can_edit, t.can_assign, t.can_close, t.can_delete
FROM roles r
CROSS JOIN (
  VALUES
    ('Dashboard', TRUE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Slot View', FALSE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Raise ticket', TRUE, TRUE, FALSE, FALSE, FALSE, FALSE),
    ('Update ticket', TRUE, TRUE, TRUE, FALSE, TRUE, FALSE),
    ('All tickets', TRUE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Work report', FALSE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Device list', TRUE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Add device', FALSE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Device history', FALSE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Scan QR', FALSE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Issue master', TRUE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Road master', FALSE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Users', FALSE, FALSE, FALSE, FALSE, FALSE, FALSE),
    ('Roles & permissions', FALSE, FALSE, FALSE, FALSE, FALSE, FALSE)
) AS t(screen, can_view, can_create, can_edit, can_assign, can_close, can_delete)
WHERE r.name = 'Bot'
  AND NOT EXISTS (
    SELECT 1 FROM role_permissions rp
    WHERE rp.role_id = r.id AND rp.screen = t.screen
  );
