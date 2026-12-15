import { Link } from 'react-router-dom';

/** SIPL company logo */
export const BRAND_LOGO_URL = '/images/sipl-logo.png';

type BrandLogoProps = {
  className?: string;
  imgClassName?: string;
  collapsed?: boolean;
  showName?: boolean;
};

export default function BrandLogo({
  className = '',
  imgClassName = '',
  collapsed = false,
  showName = true,
}: BrandLogoProps) {
  if (collapsed) {
    return (
      <Link
        to="/"
        className={`inline-flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-md bg-black ${className}`}
        aria-label="SIPL home"
      >
        <img
          src={BRAND_LOGO_URL}
          alt="SIPL"
          className={`h-9 w-9 object-contain ${imgClassName}`}
        />
      </Link>
    );
  }

  return (
    <Link
      to="/"
      className={`inline-flex items-center gap-2 min-w-0 ${className}`}
      aria-label="SIPL home"
    >
      <img
        src={BRAND_LOGO_URL}
        alt="SIPL"
        className={`h-10 w-auto max-w-[132px] object-contain object-left ${imgClassName}`}
      />
      {showName ? (
        <span className="truncate text-base font-extrabold tracking-tight text-slate-900">
          SIPL
        </span>
      ) : null}
    </Link>
  );
}
