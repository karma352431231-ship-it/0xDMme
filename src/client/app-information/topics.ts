import { t } from '../../shared/i18n/index.ts';
import type { SettingsGlyph } from '../settings-ui/index.ts';

export interface AppTopic {
  id: 'protection' | 'privacy' | 'terms' | 'help';
  icon: SettingsGlyph;
  label: string;
  parts: readonly { title: string; points: readonly string[] }[];
}

/**
 * What the app tells people about itself. Every sentence describes current
 * behavior: a change to encryption, retention, moderation, outside services or
 * accounts must update the matching text here in both languages.
 */
export function appTopics(): readonly AppTopic[] {
  return [protection(), privacy(), terms(), help()];
}

function protection(): AppTopic {
  return {
    id: 'protection',
    icon: 'lock',
    label: t('How your chats are protected'),
    parts: [
      {
        title: t('Only the people in the chat can read it'),
        points: [
          t(
            'Your device encrypts each message before sending it. Only the devices in the chat can open it. We cannot read it.',
          ),
          t(
            'This covers private chats, groups, status, files, voice messages and @ messages.',
          ),
          t(
            'Posts, comments and public profiles are different: they are public.',
          ),
        ],
      },
      {
        title: t('Two protections together'),
        points: [
          t(
            'Each message combines X25519, trusted across the internet today, with ML-KEM-768, designed to resist quantum computers. Someone would have to break both.',
          ),
        ],
      },
      {
        title: t('Voice calls'),
        points: [
          t(
            'Calls are encrypted and always go through a relay server, so the other person does not see your IP address. The relay cannot hear the call.',
          ),
        ],
      },
      {
        title: t('Your recovery code'),
        points: [
          t('It opens your messages on a new device.'),
          t(
            'We do not have a copy. If you lose the code and all your devices, nobody can recover your messages, including us.',
          ),
        ],
      },
      {
        title: t('What this does not protect against'),
        points: [
          t('A device that was hacked or left unlocked.'),
          t('Someone in the chat copying or showing what they received.'),
          t(
            'The app has not had an independent security audit. No app can promise absolute security.',
          ),
        ],
      },
    ],
  };
}

function privacy(): AppTopic {
  return {
    id: 'privacy',
    icon: 'shield',
    label: t('Privacy policy'),
    parts: [
      {
        title: t('What we do not ask for'),
        points: [
          t('Your email, phone number or real name.'),
          t('We do not sell your data and we do not show ads.'),
        ],
      },
      {
        title: t('What we store'),
        points: [
          t(
            'Your wallet addresses, your linked devices and their public keys, and your sign-ins.',
          ),
          t(
            'Your contacts, requests, blocks and groups, and the name you show in contact requests.',
          ),
          t(
            'Your messages, files and vault, encrypted. We store them but cannot open them.',
          ),
          t('Everything you publish in communities and on your @ profile.'),
        ],
      },
      {
        title: t('What the server can see'),
        points: [
          t(
            'Who talks to whom, when, and the size of what is sent, but not the content.',
          ),
          t(
            'Your IP address while you are connected. We use it to limit abuse and do not keep an access log of the site.',
          ),
        ],
      },
      {
        title: t('What other people can see'),
        points: [
          t(
            'Anyone: your @ profile, followers, communities, posts, comments, shares and public stickers.',
          ),
          t('The author of a post can see who upvoted it.'),
          t('Your public profile does not show your wallet.'),
          t(
            'People in your private chats and groups may see your wallet address and the name and photo you chose.',
          ),
          t(
            'You choose whether others see that you are online and that you read a message.',
          ),
        ],
      },
      {
        title: t('How long things stay'),
        points: [
          t('Status: 24 hours.'),
          t(
            'Private messages and files: until you delete them. Deleting your own message for everyone also removes it from the vaults of the chat, but not from backups people saved.',
          ),
          t(
            'Files in groups: when the space of the group is almost full, the oldest are removed after a 24-hour notice.',
          ),
          t(
            'Posts: until you delete them. The server keeps private backup copies for safety, so deleted data can stay in them for some time.',
          ),
          t('Sign-in: about 400 days, or until you sign out.'),
          t(
            'We count visits with a random marker that is not linked to your account, wallet or device. The server removes it after 30 days; your browser keeps it for up to a year.',
          ),
        ],
      },
      {
        title: t('Other services'),
        points: [
          t(
            'GIFs come from KLIPY and some videos from their own sites. They load only if you allow it, and those services then receive your IP address.',
          ),
          t(
            'Notifications are delivered by Apple, Google or your browser maker. They do not receive the text of your private messages; your device opens it to show a preview.',
          ),
          t('Your wallet app has its own privacy policy.'),
        ],
      },
      {
        title: t('Your account'),
        points: [
          t(
            'You can delete messages and posts, clear your vault, save a backup and revoke devices.',
          ),
          t('There is no option to delete the whole account yet.'),
          t('If this policy changes, the new text appears here.'),
        ],
      },
    ],
  };
}

function terms(): AppTopic {
  return {
    id: 'terms',
    icon: 'file',
    label: t('Terms of use'),
    parts: [
      {
        title: t('Who can use it'),
        points: [
          t('You must be at least 18 years old.'),
          t('By using 0xDMme, you agree to these terms.'),
        ],
      },
      {
        title: t('Your responsibility'),
        points: [
          t('You are responsible for what you publish and send.'),
          t(
            'Keep your wallet and recovery code safe. We never ask for your seed phrase or private key.',
          ),
          t(
            'What you publish stays yours. By publishing it, you let us store it and show it in the app.',
          ),
        ],
      },
      {
        title: t('What is not allowed'),
        points: [
          t('Illegal content, and any sexual content involving minors.'),
          t('Scams, malware, spam and attacks on the service.'),
          t(
            'Threats, harassment, exposing private data and pretending to be someone else.',
          ),
          t(
            'Sexually explicit content outside communities marked NSFW, and intimate images shared without consent.',
          ),
        ],
      },
      {
        title: t('Moderation'),
        points: [
          t('Community owners and moderators take care of their communities.'),
          t(
            'We may remove public content or limit accounts that break these terms.',
          ),
          t(
            'We cannot read private chats, so in them you decide: accept, block or leave.',
          ),
        ],
      },
      {
        title: t('Crypto'),
        points: [
          t('Nothing in the app is financial advice.'),
          t(
            'We do not hold your money and cannot reverse a transaction. Check links, contracts and people before you act.',
          ),
        ],
      },
      {
        title: t('The service'),
        points: [
          t(
            'The app is offered as it is. It can change, fail or stop, so keep your own backup of what matters.',
          ),
          t('If these terms change, the new text appears here.'),
        ],
      },
    ],
  };
}

function help(): AppTopic {
  return {
    id: 'help',
    icon: 'help',
    label: t('Help'),
    parts: [
      {
        title: t('Use the app on another device'),
        points: [
          t(
            'Sign in with the same wallet and enter your recovery code, or link it with the QR code in Settings, Connected devices.',
          ),
        ],
      },
      {
        title: t('I lost a device'),
        points: [
          t(
            'On another device, open Settings, Connected devices, and revoke the lost one. Revoking does not erase what it already received.',
          ),
        ],
      },
      {
        title: t('I lost my recovery code'),
        points: [
          t(
            'If a device is still connected, open Settings, Connected devices, and replace the code there now.',
          ),
        ],
      },
      {
        title: t('I am afraid of losing my wallet'),
        points: [
          t(
            'Add a backup wallet in Settings, Privacy and Security. It also signs in to your account.',
          ),
        ],
      },
      {
        title: t('Keep my own copy'),
        points: [t('Save a backup file in Settings, Vault and backup.')],
      },
      {
        title: t('Report or block someone'),
        points: [
          t(
            'Open the "⋯" menu of a post or profile to report or block. In a private chat, the same menu blocks the contact.',
          ),
        ],
      },
    ],
  };
}
