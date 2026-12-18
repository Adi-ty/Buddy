export const cases = [
  [
    'Storage',
    'All project notes remain on the laptop. SQLite persists decisions without sending documents to a server.',
    'Where do we keep architecture knowledge?',
  ],
  [
    'Token safety',
    'Credentials belong in the operating system keychain. Never write authentication secrets into ordinary preferences.',
    'How should we protect passwords?',
  ],
  [
    'Ownership',
    'RequestBridge validates the owner before delivering a permission response. The first confirmed answer closes the request.',
    'RequestBridge',
  ],
  [
    'Cancellation',
    'When a project is deleted, cancel outstanding indexing jobs and discard late embedding results.',
    'What happens if I forget a repository during processing?',
  ],
  [
    'Capture',
    'Claude Stop hooks save the final assistant reply as an unconfirmed handoff. Transcripts and user prompts are excluded.',
    'Which conversations become memories?',
  ],
  [
    'Appearance',
    'The desktop companion supports light and dark themes and uses native screen placement.',
    'How can I change the app colors?',
  ],
  [
    'Offline',
    'Keyword search remains available when the semantic model cannot load. Downloading weights requires internet only once.',
    'Does searching work without wifi?',
  ],
  [
    'Revocation',
    'Every MCP read authenticates the project credential. Revoking access prevents subsequent retrieval from old clients.',
    'Can a disconnected coding agent still read notes?',
  ],
]
