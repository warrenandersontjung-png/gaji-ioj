# Architecture

The site uses native ES modules and static HTML. No application server runs the payroll engine.
`firebase-init.js` initializes Auth and Firestore and resolves the signed-in user's role.
`sidebar.js` chooses visible sections. Authorization must still hold without that navigation.

| Entry | Flow |
|---|---|
| index.html | Authenticate, resolve a role, enter the dashboard |
| payroll.html + script.js | Observe roster and wages, handle forms, process pending inputs, display totals and export |
| team.html + team-access.js | Owner-only access changes, secondary Auth instance for account creation |
| worker-detail.html | Read the selected session payload, render a payslip, launch the edit transaction for eligible records |

`payroll-fields.js` owns dynamic inputs. `employee-editor.js` collects changes.
`payroll-transactions.js` rechecks current documents before saving. `payroll-utils.js` calculates
the breakdown used by the UI. `audit-log.js` attaches field-name events inside transactions.

`payroll-pages.js` follows document-ID cursors for the whole selected month. Only complete server
results feed totals. All-period history is an explicit snapshot. Refresh it to see subsequent writes.
Owner exports load external libraries on demand through `export-libraries.js`.
