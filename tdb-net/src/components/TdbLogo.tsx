"use client";

import React from "react";

interface TdbLogoProps {
  size?: number;
  className?: string;
}

export function TdbLogo({ size = 20, className = "" }: TdbLogoProps) {
  return (
    <img
      src="/logo.png"
      alt="TDB logo"
      width={size}
      height={size}
      decoding="async"
      className={`shrink-0 rounded-[5px] object-cover select-none ${className}`}
      style={{ width: size, height: size }}
    />
  );
}
