"use client";

import { Alert, type SxProps, type Theme } from "@mui/material";
import { useTranslation } from "react-i18next";

import { useSipServiceStatus } from "@/api/ss/siptunnelProvider";

// Shown wherever SIP is offered while the capability itself is unavailable:
// the sip subcommand is not registered on the signalling server, or it has
// not answered a signalling-layer ping in time.
export default function SipUnavailableAlert({ sx }: { sx?: SxProps<Theme> }) {
  const { t } = useTranslation();
  const status = useSipServiceStatus();
  if (status.state !== "unavailable") return null;
  return (
    <Alert severity="warning" sx={sx} data-testid="sip-unavailable">
      {t("chat.sip.unavailable")}
    </Alert>
  );
}
