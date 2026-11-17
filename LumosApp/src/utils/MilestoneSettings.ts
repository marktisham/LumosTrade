import { LumosDatastore } from 'lumostrade';

const SETTING_NAME = 'MilestoneSettings';

export type MilestoneSettingsData = {
  showOnCharts: boolean;
};

const DEFAULT_SETTINGS: MilestoneSettingsData = {
  showOnCharts: true,
};

export async function GetMilestoneSettings(): Promise<MilestoneSettingsData> {
  try {
    const stored = await new LumosDatastore().Get(SETTING_NAME);
    return {
      showOnCharts: typeof stored?.showOnCharts === 'boolean' ? stored.showOnCharts : DEFAULT_SETTINGS.showOnCharts,
    };
  } catch (error) {
    console.error('Error loading milestone settings, using defaults:', error);
    return { ...DEFAULT_SETTINGS };
  }
}

export async function SetMilestoneSettings(settings: MilestoneSettingsData): Promise<void> {
  await new LumosDatastore().Set(SETTING_NAME, { showOnCharts: settings.showOnCharts });
}
