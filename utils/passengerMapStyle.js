// utils/passengerMapStyle.js
// The passenger app's maps (Dec 2026 polish, phase 4). Calmer than the
// driver's map (utils/driverMapStyle.js), which is tuned for reading streets
// at speed: soft grey land, white streets, quiet main roads and labels, so
// the midnight route, the lime pickup and the car stand out. Shop and
// business pins and bus/rail lines are off; parks and water stay as
// landmarks.
export const PASSENGER_MAP_STYLE = [
  { elementType: 'geometry', stylers: [{ color: '#f1f2f4' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#5f6470' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#ffffff' }, { weight: 3 }] },
  { elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
  { featureType: 'administrative.locality', elementType: 'labels.text.fill', stylers: [{ color: '#2b303b' }] },
  { featureType: 'administrative.neighborhood', elementType: 'labels.text.fill', stylers: [{ color: '#8a909c' }] },

  { featureType: 'poi', stylers: [{ visibility: 'off' }] },
  { featureType: 'poi.park', stylers: [{ visibility: 'on' }] },
  { featureType: 'poi.park', elementType: 'geometry', stylers: [{ color: '#dcebd5' }] },
  { featureType: 'poi.park', elementType: 'labels', stylers: [{ visibility: 'off' }] },
  { featureType: 'landscape.man_made', elementType: 'geometry', stylers: [{ color: '#eceef1' }] },

  { featureType: 'road', elementType: 'geometry.fill', stylers: [{ color: '#ffffff' }] },
  { featureType: 'road', elementType: 'geometry.stroke', stylers: [{ color: '#dfe2e7' }] },
  { featureType: 'road', elementType: 'labels.text.fill', stylers: [{ color: '#7a808c' }] },
  { featureType: 'road.arterial', elementType: 'geometry.fill', stylers: [{ color: '#ffffff' }] },
  { featureType: 'road.highway', elementType: 'geometry.fill', stylers: [{ color: '#fdf3d6' }] },
  { featureType: 'road.highway', elementType: 'geometry.stroke', stylers: [{ color: '#f0dca4' }] },
  { featureType: 'road.highway', elementType: 'labels.text.fill', stylers: [{ color: '#6b6250' }] },

  { featureType: 'transit', stylers: [{ visibility: 'off' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#cfe1f3' }] },
  { featureType: 'water', elementType: 'labels.text.fill', stylers: [{ color: '#6f8fb3' }] },
];
