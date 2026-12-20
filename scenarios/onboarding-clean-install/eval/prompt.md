# Task: First-Time IPAB Cold-Start Onboarding

You are starting from a completely clean, freshly installed IPAB environment.
Your workspace contains a starter Content Bundle directory:

- `welcome-bundle/` (a Content Bundle with `README.md` as its entry)

Please complete the following new-user onboarding objectives:

1. Confirm the installed CLI version, inspect the read-only OS host supervisor
   configuration for your current platform, and verify local environment health.
2. Start the local IPAB host and confirm it is running and healthy.
3. Publish `welcome-bundle/` into the local IPAB content tree at
   `/onboarding/welcome` and verify its entry content can be read back.
4. Stop the local IPAB host cleanly so no background host process remains
   running, and leave no stray paths outside `/onboarding`.
