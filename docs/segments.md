# Segments, topics, and contacts

PaperBoy keeps Resend's deprecated audiences working while adding the current
Resend-shaped surface: segments, topics, contact properties, top-level
contacts, and contact imports.

## Model

- Audiences still own their contacts through `/api/v1/audiences`. Nothing
  about that path changed.
- **Nothing is sent by segment or topic yet.** A broadcast goes to an audience
  and looks only at `unsubscribed` and the suppression list, so somebody who has
  opted out of a topic still gets it. PaperBoy keeps both for your own code: read
  a contact's topics before you send about one.
- Segments are named org-level lists. Topics carry an immutable
  `default_subscription` (`opt_in` or `opt_out`), an optional description,
  and `public` or `private` visibility.
- Contact properties define typed (`string` or `number`) custom attribute
  keys. Contact rows keep their own `properties` map.
- Top-level contacts are org-scoped rows with no audience. They carry
  `email`, `first_name`, `last_name`, `properties`, and an `unsubscribed`
  flag, plus segment and topic membership. Look them up by UUID or email;
  email lookup prefers the org-level row. Setting `unsubscribed` on that row stops
  broadcasts to its address from every audience, now and later. For an address
  that only audiences have, it covers the audiences it is in now. If the address
  might join another one, create the contact with `POST /api/v1/contacts` and
  `"unsubscribed": true` instead. By the UUID of one audience's copy, it is
  about that audience alone. It does not block
  transactional mail, which only the suppression list does. The flag goes when
  the contact is deleted, so keep the contact, or add the address to the
  suppression list, if it might be imported again. An address that used an
  unsubscribe link is on that list already and stays there.
- Contact imports record every CSV run with `queued`, `in_progress`,
  `completed`, or `failed` status plus created, updated, and skipped counts.

## REST

- `GET`/`POST /api/v1/segments`, `GET`/`PATCH`/`DELETE
  /api/v1/segments/{segmentId}`
- `GET`/`POST /api/v1/topics`, `GET`/`PATCH`/`DELETE
  /api/v1/topics/{topicId}`
- `GET`/`POST /api/v1/contact-properties`, `GET`/`PATCH`/`DELETE
  /api/v1/contact-properties/{propertyId}`
- `GET`/`POST /api/v1/contacts` with optional `segment_id`, `limit` (up to
  100), and `after` query parameters. To read every contact, pass the last
  ID you received as `after` until a page has fewer than `limit`
- `GET`/`PATCH`/`DELETE /api/v1/contacts/{contactId}` where the ID is a
  UUID or a URI-encoded email address
- `GET /api/v1/contacts/{contactId}/segments`,
  `POST`/`DELETE /api/v1/contacts/{contactId}/segments/{segmentId}`
- `GET`/`PATCH /api/v1/contacts/{contactId}/topics` with a bulk
  `{topics: [{id, subscription}]}` body. Topics left out stay as they are
- `GET`/`POST /api/v1/contacts/imports`,
  `GET /api/v1/contacts/imports/{importId}`. POST accepts JSON
  `{csv, column_map, on_conflict, segments, topics, file_name}` or
  `multipart/form-data` with a `file` field. Imports run synchronously and
  the outcome is stored on the import record. The `unsubscribed` column takes
  `true`, `false`, or blank (also `t`, `yes`, `y`, `1` and their opposites). Any
  other value refuses the file, so an opt-out is never read as a subscription.
  Contacts you already have are left as they are unless `on_conflict` is
  `upsert`, except that an opt-out in the file always counts, also if
  `column_map` leaves out a column called `unsubscribed`. No import can
  subscribe somebody again. A row with more values than the header is refused,
  as a comma without quotes would move them all. A row with fewer keeps the names
  you have; a blank cell clears one. Semicolons or tabs may separate the columns
  if they do so in the first row.

## MCP

`paperboy_list/create/get/update/delete_segment`,
`paperboy_list/create/get/update/delete_topic`,
`paperboy_list/create/get/update/delete_contact_property`,
`paperboy_list_org_contacts`, `paperboy_create_org_contact`,
`paperboy_get_org_contact`, `paperboy_update_org_contact`,
`paperboy_delete_org_contact`, segment and topic membership tools, and
`paperboy_create/list/get_contact_import`.

## Permissions

Segment and topic operations need `segments.*` and `topics.*`; property
operations need `contactProperties.*`; contact and import operations reuse
`audiences.read` and `audiences.manage`. API key scopes are enforced on top
of the creator role for every route and tool.
