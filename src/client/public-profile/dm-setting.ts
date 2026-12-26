import { t, translatedError } from '../../shared/i18n/index.ts';
import { dmSettings } from '../../shared/dm-settings/index.ts';
import type { DmSettings } from '../../shared/dm-settings/index.ts';
import {
  settingGroup,
  settingRow,
  settingSwitch,
} from '../settings-ui/index.ts';
import type { PublicProfiles } from './controller.ts';

/**
 * "Block new DMs" of the public profile (owner, 26/12/2026). Like the other
 * switches it applies when changed; a failed save shows the saved value.
 */
export class DmSettingControl {
  private readonly controller: Pick<PublicProfiles, 'perform' | 'profile'>;
  private host: HTMLElement | null = null;
  private saved: DmSettings | null = null;
  private saving = false;
  private generation = 0;
  constructor(controller: DmSettingControl['controller']) {
    this.controller = controller;
  }
  mount(host: HTMLElement | null): void {
    this.host = host;
    if (!host) return;
    host.innerHTML =
      settingGroup({
        title: t('Direct messages'),
        rows: settingRow({
          icon: 'message',
          label: t('Block new DMs'),
          tip: t(
            'Nobody can start a new conversation with you through your handle. Conversations you already have stay open, and you can still write first.',
          ),
          for: 'profile-dm-closed',
          control: settingSwitch({
            id: 'profile-dm-closed',
            attributes: 'data-profile-dm-closed',
          }),
        }),
      }) + '<p data-profile-dm-status role="status"></p>';
    const field = this.field();
    field?.addEventListener('change', () => void this.save(field.checked));
    this.paint();
  }
  /** Reads the choice again once the owner's profile is known. */
  async refresh(): Promise<void> {
    if (!this.host || this.saving) return;
    const generation = this.generation;
    const next = this.controller.profile
      ? dmSettings(await this.controller.perform('dm-settings-state', {}))
      : null;
    if (generation !== this.generation) return;
    this.saved = next;
    this.paint();
  }
  leave(): void {
    this.host = null;
  }
  clear(): void {
    this.generation++;
    this.saved = null;
    this.saving = false;
    this.paint();
  }
  private async save(closed: boolean): Promise<void> {
    if (!this.saved || this.saving) return;
    const generation = this.generation;
    this.saving = true;
    this.paint();
    let failure = '';
    try {
      const next = dmSettings(
        await this.controller.perform('dm-settings', {
          closed,
          revision: this.saved.revision,
        }),
      );
      if (generation === this.generation) this.saved = next;
    } catch (error: unknown) {
      failure =
        error instanceof Error
          ? translatedError(error.message)
          : t('Could not complete the operation.');
    }
    if (generation !== this.generation) return;
    this.saving = false;
    this.paint(failure);
  }
  private paint(status = ''): void {
    const field = this.field();
    if (!this.host || !field) return;
    this.host.hidden = this.saved === null;
    field.checked = this.saved?.closed ?? false;
    field.disabled = this.saving;
    const output = this.host.querySelector('[data-profile-dm-status]');
    if (output) output.textContent = status;
  }
  private field(): HTMLInputElement | null {
    return (
      this.host?.querySelector<HTMLInputElement>('[data-profile-dm-closed]') ??
      null
    );
  }
}
