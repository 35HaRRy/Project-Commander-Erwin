import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { RecoveryBoundary } from './RecoveryBoundary';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('Dashboard root element is missing');

createRoot(root).render(
  <StrictMode>
    <RecoveryBoundary title="Dashboard unavailable"><App /></RecoveryBoundary>
  </StrictMode>,
);
