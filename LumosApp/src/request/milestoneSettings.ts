import { Request, Response } from 'express';
import { GetMilestoneSettings, SetMilestoneSettings } from '../utils/MilestoneSettings';

export default async function milestoneSettingsRequest(req: Request, res: Response) {
  try {
    if (req.method === 'GET') {
      res.json(await GetMilestoneSettings());
      return;
    }

    if (req.method === 'POST') {
      const isDemoMode = process.env.DEMO_MODE === 'True' || process.env.DEMO_MODE === 'true';
      const allowDemoEdits = process.env.DEMO_ALLOW_EDITS === 'True' || process.env.DEMO_ALLOW_EDITS === 'true';
      if (isDemoMode && !allowDemoEdits) {
        res.status(403).json({ error: 'Edits are disabled in demo mode' });
        return;
      }

      const { showOnCharts } = req.body || {};
      if (typeof showOnCharts !== 'boolean') {
        res.status(400).json({ error: 'showOnCharts must be a boolean' });
        return;
      }

      await SetMilestoneSettings({ showOnCharts });
      res.json({ showOnCharts });
      return;
    }

    res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('Error handling milestone settings request:', error);
    res.status(500).json({ error: 'Failed to process milestone settings' });
  }
}
