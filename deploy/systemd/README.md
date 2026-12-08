# systemd user units

The board runs from `~/Documents/BartGroup/board` as two user services. Install or update:

```bash
cp deploy/systemd/board-*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now board-web board-runner
```

Restart the runner only while it is idle (no ticket running).
