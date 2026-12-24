# Payroll portal

Static browser application for roster maintenance, payroll submissions, review, payslips and Team access.
Firebase Auth identifies users. Firestore holds operational records. The repository is public.
Keep private exports, credentials, environment files, real fixtures and operator records outside Git.

## Start safely

Follow the [local development guide](handbook/LOCAL_DEVELOPMENT.md) to install the
development tools and use the local emulators with synthetic data. Use the browser
test fixture for local testing. Opening the site directly loads its configured Firebase project.

## Developer guide

- [Architecture](handbook/ARCHITECTURE.md)
- [Testing](handbook/TESTING.md)
- [Release checklist](handbook/DEPLOYMENT.md)
- [Encrypted backup and emulator restore drill](docs/BACKUP_RUNBOOK.md)
