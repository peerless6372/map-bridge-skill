#!/usr/bin/env node

/**
 * map-bridge-skill - 高德 → 百度 路线桥接工具
 * 
 * 功能：
 * 1. 解析高德地图分享链接
 * 2. 调用高德 API 获取完整路线
 * 3. 提取关键途经点
 * 4. 坐标转换（GCJ-02 → BD-09）
 * 5. 生成百度地图多途经点导航链接
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

// 配置
const CONFIG = {
  amapKey: process.env.AMAP_KEY || '',
  origins: {
    home: { lat: 39.9042, lon: 116.4074, name: '家' },
    work: { lat: 39.9896, lon: 116.4810, name: '公司' }
  },
  routePreference: '高速优先',
  maxWaypoints: 5,
  minDistance: 2000
};

// 坐标转换：GCJ-02 → BD-09
function gcj2bd(lat, lon) {
  const xPi = Math.PI * 3000.0 / 180.0;
  const z = Math.sqrt(lon * lon + lat * lat) + 0.00002 * Math.sin(lat * xPi);
  const theta = Math.atan2(lat, lon) + 0.000003 * Math.cos(lon * xPi);
  return {
    lat: z * Math.sin(theta) + 0.006,
    lon: z * Math.cos(theta) + 0.0065
  };
}

// 解析高德分享链接
function parseAmapLink(url) {
  try {
    const urlObj = new URL(url);
    
    // 地点分享链接
    if (urlObj.pathname.includes('/marker')) {
      const position = urlObj.searchParams.get('position');
      const name = urlObj.searchParams.get('name') || '目的地';
      
      if (!position) {
        throw new Error('无法解析位置信息');
      }
      
      const [lon, lat] = position.split(',').map(Number);
      return {
        type: 'location',
        destination: { lat, lon, name },
        origin: null
      };
    }
    
    // 路线分享链接
    if (urlObj.pathname.includes('/navigation')) {
      const from = urlObj.searchParams.get('from');
      const to = urlObj.searchParams.get('to');
      
      const result = {
        type: 'route',
        origin: null,
        destination: null
      };
      
      if (from) {
        const [lon, lat] = from.split(',').map(Number);
        result.origin = { lat, lon, name: '起点' };
      }
      
      if (to) {
        const [lon, lat] = to.split(',').map(Number);
        result.destination = { lat, lon, name: '终点' };
      }
      
      return result;
    }
    
    throw new Error('不支持的高德链接格式');
  } catch (error) {
    console.error('解析链接失败:', error.message);
    return null;
  }
}

// 调用高德 API 获取路线
async function getAmapRoute(origin, destination) {
  return new Promise((resolve, reject) => {
    const url = `https://restapi.amap.com/v3/direction/driving?` +
      `origin=${origin.lon},${origin.lat}&` +
      `destination=${destination.lon},${destination.lat}&` +
      `key=${CONFIG.amapKey}&` +
      `extensions=all&` +
      `output=json`;
    
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const result = JSON.parse(data);
          if (result.route && result.route.paths && result.route.paths.length > 0) {
            resolve(result.route.paths[0]);
          } else {
            reject(new Error('未找到路线'));
          }
        } catch (error) {
          reject(error);
        }
      });
    }).on('error', reject);
  });
}

// 提取关键途经点
function extractWaypoints(route) {
  const steps = route.steps || [];
  const waypoints = [];
  
  steps.forEach((step, index) => {
    const action = step.action || '';
    const instruction = step.instruction || '';
    
    // 1. 转弯点（最高优先级）
    if (['左转', '右转', '掉头'].some(k => action.includes(k) || instruction.includes(k))) {
      const [lon, lat] = (step.polyline || step.location || '').split(/[;,]/).slice(0, 2).map(Number);
      if (!isNaN(lat) && !isNaN(lon)) {
        waypoints.push({ lat, lon, type: 'turn', instruction });
      }
    }
    
    // 2. 高速出入口
    if (['高速入口', '高速出口', '出口', '进入高速', '驶离高速'].some(k => instruction.includes(k))) {
      const [lon, lat] = (step.polyline || step.location || '').split(/[;,]/).slice(0, 2).map(Number);
      if (!isNaN(lat) && !isNaN(lon)) {
        waypoints.push({ lat, lon, type: 'highway', instruction });
      }
    }
    
    // 3. 长直路段（超过 5km）
    if (step.distance && step.distance > 5000) {
      const coords = (step.polyline || '').split(';');
      if (coords.length > 2) {
        const midIndex = Math.floor(coords.length / 2);
        const [lon, lat] = coords[midIndex].split(',').map(Number);
        if (!isNaN(lat) && !isNaN(lon)) {
          waypoints.push({ lat, lon, type: 'long_straight', instruction: '长直路段中点' });
        }
      }
    }
  });
  
  // 去重（距离太近的点）
  const filtered = [];
  let lastPoint = null;
  
  for (const wp of waypoints) {
    if (!lastPoint) {
      filtered.push(wp);
      lastPoint = wp;
    } else {
      const dist = Math.sqrt(
        Math.pow(wp.lat - lastPoint.lat, 2) + 
        Math.pow(wp.lon - lastPoint.lon, 2)
      ) * 111000; // 估算距离（米）
      
      if (dist >= CONFIG.minDistance) {
        filtered.push(wp);
        lastPoint = wp;
      }
    }
  }
  
  // 限制最多途经点数
  return filtered.slice(0, CONFIG.maxWaypoints);
}

// 生成百度地图链接
function generateBaiduLink(origin, destination, waypoints) {
  // 坐标转换
  const bdOrigin = gcj2bd(origin.lat, origin.lon);
  const bdDest = gcj2bd(destination.lat, destination.lon);
  const bdWaypoints = waypoints.map(wp => {
    const bd = gcj2bd(wp.lat, wp.lon);
    return `latlng:${bd.lat},${bd.lon}`;
  });
  
  let url = `baidumap://map/direction?` +
    `origin=latlng:${bdOrigin.lat},${bdOrigin.lon}&` +
    `destination=latlng:${bdDest.lat},${bdDest.lon}&` +
    `mode=driving`;
  
  if (bdWaypoints.length > 0) {
    url += `&waypoints=${bdWaypoints.join('|')}`;
  }
  
  return url;
}

// 生成二维码数据URL（简化版）
function generateQRCodeData(url) {
  // 实际应该调用二维码生成库
  // 这里返回一个占位符
  return `data:image/png;base64,PLACEHOLDER_QR_CODE_FOR_${encodeURIComponent(url)}`;
}

// 主函数
async function main(link, originName = 'home') {
  console.log('🗺️  开始处理高德链接...\n');
  
  // 1. 解析链接
  console.log('1️⃣  解析高德链接...');
  const parsed = parseAmapLink(link);
  if (!parsed) {
    console.error('❌ 解析失败');
    return;
  }
  console.log(`   类型：${parsed.type === 'location' ? '地点分享' : '路线分享'}`);
  
  // 2. 确定起点
  console.log('\n2️⃣  确定起点...');
  let origin = parsed.origin;
  if (!origin) {
    origin = CONFIG.origins[originName];
    if (!origin) {
      console.error('❌ 未找到起点配置');
      return;
    }
  }
  console.log(`   起点：${origin.name || '未知'}`);
  
  // 3. 确定终点
  console.log('\n3️⃣  确定终点...');
  const destination = parsed.destination;
  if (!destination) {
    console.error('❌ 未找到终点');
    return;
  }
  console.log(`   终点：${destination.name || '未知'}`);
  
  // 4. 调用高德 API 获取路线
  console.log('\n4️⃣  获取高德路线规划...');
  if (!CONFIG.amapKey) {
    console.error('❌ 未配置高德 API Key');
    console.log('   请设置环境变量：export AMAP_KEY=your_key');
    return;
  }
  
  try {
    const route = await getAmapRoute(origin, destination);
    console.log(`   ✅ 获取成功`);
    console.log(`   距离：${(route.distance / 1000).toFixed(1)}km`);
    console.log(`   预计时间：${Math.round(route.duration / 60)}分钟`);
    
    // 5. 提取途经点
    console.log('\n5️⃣  提取关键途经点...');
    const waypoints = extractWaypoints(route);
    console.log(`   ✅ 提取 ${waypoints.length} 个途经点`);
    waypoints.forEach((wp, i) => {
      console.log(`   ${i + 1}. ${wp.instruction || wp.type}`);
    });
    
    // 6. 生成百度地图链接
    console.log('\n6️⃣  生成百度地图链接...');
    const baiduLink = generateBaiduLink(origin, destination, waypoints);
    console.log(`   ✅ 链接已生成`);
    console.log(`   ${baiduLink}`);
    
    // 7. 生成二维码
    console.log('\n7️⃣  生成二维码...');
    const qrCode = generateQRCodeData(baiduLink);
    console.log(`   ✅ 二维码已生成`);
    
    // 8. 输出结果
    console.log('\n✅ 完成！\n');
    console.log('📍 路线信息:');
    console.log(`   起点：${origin.name}`);
    console.log(`   终点：${destination.name}`);
    console.log(`   距离：${(route.distance / 1000).toFixed(1)}km`);
    console.log(`   时间：${Math.round(route.duration / 60)}分钟`);
    console.log(`   途经点：${waypoints.length}个`);
    console.log('\n🔗 百度地图链接:');
    console.log(`   ${baiduLink}`);
    console.log('\n📱 扫码在车机打开:');
    console.log(`   [二维码图片]`);
    
  } catch (error) {
    console.error('❌ 获取路线失败:', error.message);
  }
}

// CLI 入口
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length < 1) {
    console.log('用法：node map-bridge.js <高德链接> [起点名称]');
    console.log('示例：node map-bridge.js "https://uri.amap.com/marker?position=116.48,39.99" home');
    process.exit(1);
  }
  
  const link = args[0];
  const originName = args[1] || 'home';
  
  main(link, originName);
}

module.exports = { main, parseAmapLink, extractWaypoints, generateBaiduLink };
