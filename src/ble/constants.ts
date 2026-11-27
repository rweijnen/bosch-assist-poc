// GATT layout of the Smart System's MCSP service. No OS-level pairing/bonding required at this
// layer.
export const ADVERTISED_SERVICE_UUID = '0000FE02-0000-1000-8000-00805F9B34FB';
export const MCSP_SERVICE_UUID = '00000010-EAA2-11E9-81B4-2A2AE2DBCCE4';
export const MCSP_RECEIVE_CHARACTERISTIC_UUID = '00000011-EAA2-11E9-81B4-2A2AE2DBCCE4'; // notify, bike -> phone
export const MCSP_SEND_CHARACTERISTIC_UUID = '00000012-EAA2-11E9-81B4-2A2AE2DBCCE4'; // write, phone -> bike

// Requested outbound segmentation packet size — the bike negotiates its own actual value back
// during the handshake (see handshake.ts); this is just what we ask for.
export const DESIRED_MAX_SEGMENTATION_PACKET = 512;
