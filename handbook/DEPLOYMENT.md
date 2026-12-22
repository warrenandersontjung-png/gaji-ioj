# Release checklist

1. Identify the reviewed commit, hosting provider and current release. Record a known-good rollback
   revision outside the public repository. Use a clean checkout and verify the reviewed diff.
2. Follow LOCAL_DEVELOPMENT.md. Run all checks from the lockfile, including browser and rules tests.
   Review the CSS diff and ensure all browser modules are included by the hosting allowlist.
3. Confirm the hosting artifact excludes tools, backups, configuration secrets, tests and private files.
   A provider using .vercelignore follows its explicit allowlist. Other providers may not.
4. Review website, rules, IAM and data changes separately. Test old and new client compatibility
   with synthetic data. Do not combine a website release and an unreviewed schema migration.
5. Use the team's reviewed hosting process for the intended revision only. Check the delivered
   assets and important views in both roles. Avoid writing real payroll during checks.
6. On an error, pause the rollout and compare the served version with the reviewed revision.
   Revert to a compatible release. Never roll back data simply because a client asset failed.

The repository checks workflow tests changes. It does not publish or deploy anything.
