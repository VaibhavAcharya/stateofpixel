import { facts } from "../components/docs/facts";

export const FAQ: [string, string][] = [
  [
    "What do you receive from my CI?",
    "PNG files, snapshot names and their SHA-256 hashes, diff results from your runner, metadata your tests attach to snapshots, git metadata (commit, commit message, branch, base branch, pull request number, recent ancestor commits) and the CI run URL. We never receive source code, and we never run it.",
  ],
  [
    "What GitHub permissions does the app ask for?",
    "Commit statuses write, to set the check. Pull requests read and write, where read finds the PR number, base branch and squash merges, and write is not used for now. Contents read, which GitHub requires for the compare API we use to find the baseline commit. Metadata read, which every app has. Email addresses read, so you can sign in with GitHub. The app also asks for Checks write and Actions read, which it does not use for now.",
  ],
  [
    "Who can approve changes?",
    "Anyone with write access to the repository on GitHub. There are no seats, so the whole team can review.",
  ],
  [
    "Which test runners work?",
    "Anything that writes PNG files: Playwright, Cypress, BackstopJS or native app screenshots. The CLI captures Storybook stories on its own. The file path becomes the snapshot name.",
  ],
  [
    "How do you handle flaky screenshots?",
    "Screenshots render in your own CI, so they match what your tests see. The CLI ignores anti-aliasing by default and has a color threshold. A snapshot that flips back and forth on main is marked as looking flaky, with a link to the fixes. For stable renders, run capture in the Playwright Docker image and disable animations.",
  ],
  [
    "What happens when stateofpixel is down?",
    "The upload step prints a warning and exits 0, so your pipeline keeps going. Pass --strict if you want it to fail instead.",
  ],
  [
    "Do you support GitLab or Bitbucket?",
    "No. stateofpixel is GitHub only. Other CI providers work with a project token, as long as the repository is on GitHub.",
  ],
  [
    "Is it open source?",
    "Yes. The CLI, the server and the web app are MIT licensed, with their source at github.com/VaibhavAcharya/stateofpixel.",
  ],
  [
    "What is in the Free plan?",
    `${facts.freeStorage} of stored screenshots. Snapshots, builds, projects and reviewers are not charged. No card needed. Pull request images are kept ${facts.retentionDays} days by default.`,
  ],
  [
    "What happens when the free storage is full?",
    `The CLI and the account pages warn at ${facts.storageWarning}. At 100%, a ${facts.graceDays} day grace period starts. After it, new images are not stored and the check passes with a note, so CI keeps passing. Upgrade, or lower retention to free space.`,
  ],
  [
    "What happens if I cancel a paid plan?",
    `Cancel at the next billing date and the plan stays until the end of the billing period. Then the account moves to the Free plan with ${facts.freeStorage} of storage.`,
  ],
];

const ANSWERED_ABOVE = [
  "What do you receive from my CI?",
  "What happens when stateofpixel is down?",
  "What happens when the free storage is full?",
];

export const QUESTIONS = FAQ.filter(
  ([question]) => !ANSWERED_ABOVE.includes(question),
);
