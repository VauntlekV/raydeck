interface BrandMarkProps {
  size?: number;
  animated?: boolean;
  className?: string;
}

export function BrandMark({ size = 22, animated = false, className }: BrandMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      className={className}
      style={{ flexShrink: 0 }}
    >
      <rect x="2" y="2" width="60" height="60" rx="15" fill="#1b1a17" />
      <rect x="3" y="3" width="58" height="58" rx="14" fill="none" stroke="#34332e" strokeWidth="1.5" />
      <path
        d="M14 36 L27 15 H36 L23 36 Z"
        fill="#f06636"
        className={animated ? "login-logo-dot" : undefined}
      />
      <path d="M27 36 L40 15 H49 L36 36 Z" fill="#f7f6f1" />
      <path d="M40 36 L46 26.2 H50.5 L44.5 36 Z" fill="#f7f6f1" opacity="0.45" />
      <rect x="14" y="42" width="36" height="7" rx="2" fill="#f7f6f1" />
    </svg>
  );
}
