import React from "react";

interface IconProps {
  size?: number;
  className?: string;
}

export function BrandMark({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <line x1="6.25" y1="1.5" x2="6.25" y2="14.5" stroke="#CF1041" strokeWidth="1.6" />
      <circle cx="7.75" cy="8" r="4.35" stroke="#CF1041" strokeWidth="1.35" />
      <line x1="3.5" y1="9.6" x2="14.25" y2="9.6" stroke="#CF1041" strokeWidth="1.35" />
    </svg>
  );
}

export function SidebarIcon({ size = 15, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.75" />
      <line x1="5.75" y1="2.25" x2="5.75" y2="13.75" />
    </svg>
  );
}

export function DockIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="1.75" y="2.5" width="12.5" height="11" rx="1.75" />
      <line x1="9.75" y1="2.5" x2="9.75" y2="13.5" />
      <line x1="11.5" y1="5.75" x2="12.75" y2="5.75" />
      <line x1="11.5" y1="8.25" x2="12.75" y2="8.25" />
    </svg>
  );
}

export function PinIcon({ size = 13, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M5.25 2.5h5.5l-.9 3.75 1.9 2.25H4.25l1.9-2.25-.9-3.75Z" />
      <line x1="8" y1="8.5" x2="8" y2="13.75" />
    </svg>
  );
}

export function GlassIcon({ size = 13, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="2.25" y="2.25" width="8.25" height="8.25" rx="1.5" />
      <path d="M10.5 5.5h2a1.25 1.25 0 0 1 1.25 1.25v5.75a1.25 1.25 0 0 1-1.25 1.25H6.75A1.25 1.25 0 0 1 5.5 12.5v-2" />
    </svg>
  );
}

export function LockIcon({ size = 11, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5" />
      <path d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2" />
    </svg>
  );
}

export function SearchIcon({ size = 13, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="7.25" cy="7.25" r="4.75" />
      <line x1="10.75" y1="10.75" x2="14" y2="14" />
    </svg>
  );
}

export function ChevronRightIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <polyline points="6 3.5 10.5 8 6 12.5" />
    </svg>
  );
}

export function ChevronDownIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <polyline points="3.75 6 8 10.25 12.25 6" />
    </svg>
  );
}

export function ArrowLeftIcon({ size = 13, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <line x1="12.5" y1="8" x2="3.5" y2="8" />
      <polyline points="7.25 4.25 3.5 8 7.25 11.75" />
    </svg>
  );
}

export function ArrowDownIcon({ size = 13, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <line x1="8" y1="3" x2="8" y2="12.5" />
      <polyline points="4.5 9.25 8 12.75 11.5 9.25" />
    </svg>
  );
}

export function SlidersIcon({ size = 13, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <line x1="2.5" y1="4.5" x2="13.5" y2="4.5" />
      <circle cx="5.5" cy="4.5" r="1.4" fill="currentColor" />
      <line x1="2.5" y1="11.5" x2="13.5" y2="11.5" />
      <circle cx="10.5" cy="11.5" r="1.4" fill="currentColor" />
    </svg>
  );
}

export function SunIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="8" cy="8" r="2.9" />
      <line x1="8" y1="1.75" x2="8" y2="3" />
      <line x1="8" y1="13" x2="8" y2="14.25" />
      <line x1="1.75" y1="8" x2="3" y2="8" />
      <line x1="13" y1="8" x2="14.25" y2="8" />
      <line x1="3.58" y1="3.58" x2="4.46" y2="4.46" />
      <line x1="11.54" y1="11.54" x2="12.42" y2="12.42" />
      <line x1="12.42" y1="3.58" x2="11.54" y2="4.46" />
      <line x1="4.46" y1="11.54" x2="3.58" y2="12.42" />
    </svg>
  );
}

export function MoonIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M13.2 10.1A5.5 5.5 0 0 1 5.9 2.8a5.5 5.5 0 1 0 7.3 7.3Z" />
    </svg>
  );
}

export function ColumnsIcon({ size = 13, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="1.75" y="2.5" width="12.5" height="11" rx="1.75" />
      <line x1="8" y1="2.5" x2="8" y2="13.5" />
    </svg>
  );
}

export function TimelineIcon({ size = 13, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <line x1="3" y1="2.25" x2="3" y2="13.75" />
      <line x1="6" y1="4.5" x2="13.5" y2="4.5" />
      <line x1="6" y1="8" x2="11.5" y2="8" />
      <line x1="6" y1="11.5" x2="13.5" y2="11.5" />
    </svg>
  );
}

export function ArrowRightIcon({ size = 11, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <line x1="3" y1="8" x2="12.75" y2="8" />
      <polyline points="9 4.5 12.75 8 9 11.5" />
    </svg>
  );
}

export function MinusIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <line x1="3.5" y1="8" x2="12.5" y2="8" />
    </svg>
  );
}

export function InterAgentIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="3.5" cy="8" r="2" />
      <circle cx="12.5" cy="8" r="2" />
      <line x1="5.75" y1="8" x2="10.25" y2="8" />
      <polyline points="8.5 6.25 10.25 8 8.5 9.75" />
    </svg>
  );
}

export function SubagentIcon({ size = 11, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="4" cy="4" r="1.85" />
      <circle cx="12" cy="12" r="1.85" />
      <path d="M4 5.85v3.15a3 3 0 0 0 3 3h3.15" />
      <polyline points="8.5 10.25 10.25 12 8.5 13.75" />
    </svg>
  );
}

export function CloseIcon({ size = 13, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <line x1="4" y1="4" x2="12" y2="12" />
      <line x1="12" y1="4" x2="4" y2="12" />
    </svg>
  );
}

export function PlusIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <line x1="8" y1="3.25" x2="8" y2="12.75" />
      <line x1="3.25" y1="8" x2="12.75" y2="8" />
    </svg>
  );
}

export function CopyIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M3.5 10.5H3A1.5 1.5 0 0 1 1.5 9V3A1.5 1.5 0 0 1 3 1.5H9A1.5 1.5 0 0 1 10.5 3v.5" />
    </svg>
  );
}

export function CheckIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <polyline points="3.25 8.5 6.5 11.75 12.75 4.75" />
    </svg>
  );
}

export function RefreshIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M13.25 8a5.25 5.25 0 1 1-1.4-3.57" />
      <polyline points="12.25 2.25 12.25 5 9.5 5" />
    </svg>
  );
}
