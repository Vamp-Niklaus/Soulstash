import React from 'react';
import { useNavigate } from 'react-router-dom';
import { SettingsModal } from '../../components/ui/Modals/SettingsModal.jsx';
import { useAppLayoutMode } from '../../hooks/useAppLayoutMode.js';

export function SettingsPage() {
  const navigate = useNavigate();
  const {
    verticalPreference,
    landscapePreference,
    setVerticalPreference,
    setLandscapePreference,
    isVertical,
    isLandscape
  } = useAppLayoutMode();

  return (
    <SettingsModal
      asPage
      open
      onClose={() => navigate(-1)}
      verticalPreference={verticalPreference}
      landscapePreference={landscapePreference}
      setVerticalPreference={setVerticalPreference}
      setLandscapePreference={setLandscapePreference}
      isVertical={isVertical}
      isLandscape={isLandscape}
    />
  );
}
