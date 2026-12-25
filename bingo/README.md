# Easy bingo

Bingo for a group, each on their own phone, tablet or computer. No accounts and nothing to install for players: they tap a link, type their name and play.

## Put it online

1. Open <https://render.com/deploy?repo=https://github.com/hoptonsimon/hoptonsimon/tree/claude/amazing-babbage-a18mkj> and sign in.
2. Accept the settings (they come from `render.yaml`) and choose the free plan.
3. Open the web address Render gives you. That is your bingo game.

On the free plan the site goes to sleep when nobody is using it, so the first visit can take about a minute. Open it before you invite people.

## Or play on one Wi-Fi network

With [Node.js](https://nodejs.org) 18 or newer, run `node server.js` in this folder. It prints the address for other devices to open. Keep that computer on while you play.

## How it plays

- One person starts the game and is the caller. They also get a card.
- Called numbers glow on each card until tapped. There is no time limit.
- The caller sees who is still looking, or can have numbers called automatically every 3 to 30 seconds.
- Each player can turn on a voice (including Santa and a cheeky elf), or have their numbers marked for them.
- Chat is mostly one tap: emojis float up the screen, messages pop up and vanish. Nothing is kept for more than five minutes.
- If two people complete a line on the same number, they share the win.
- An alert shows who has one number to go, wins are counted, and each win comes with a silly forfeit.
- Two kinds: 75 numbers, or 45 Christmas pictures.
- Refreshing or closing the browser keeps your card. If the caller disappears, someone else can take over.

Games are kept in memory, so restarting the server ends any game in progress.

Tests: `npm test`
