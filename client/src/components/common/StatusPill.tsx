import React from 'react';
import './StatusPill.css';

interface StatusPillProps {
  children: React.ReactNode;
  tone?: 'neutral' | 'positive' | 'quiet';
  className?: string;
}

export const StatusPill: React.FC<StatusPillProps> = ({ children, tone = 'neutral', className = '' }) => (
  <span className={`status-pill status-pill--${tone} ${className}`.trim()}>{children}</span>
);
