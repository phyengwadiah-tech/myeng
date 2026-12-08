'use strict';

const { BlobServiceClient } = require('@azure/storage-blob');
const crypto = require('crypto');
const path = require('path');

const CONTAINER_NAME = process.env.AZURE_STORAGE_CONTAINER || 'uploads';

let containerClient = null;
let storageReady = false;
let storageError = null;

async function initStorage() {
  const connStr = process.env.AZURE_STORAGE_CONNECTION_STRING;
  if (!connStr) {
    storageReady = false;
    storageError = null;
    console.log('[storage] AZURE_STORAGE_CONNECTION_STRING not set — blob uploads disabled (local extraction only).');
    return { configured: false, ready: false, container: CONTAINER_NAME };
  }

  try {
    const serviceClient = BlobServiceClient.fromConnectionString(connStr);
    containerClient = serviceClient.getContainerClient(CONTAINER_NAME);
    await containerClient.createIfNotExists();
    storageReady = true;
    storageError = null;
    console.log('[storage] Connected to Azure Blob Storage container "' + CONTAINER_NAME + '".');
    return { configured: true, ready: true, container: CONTAINER_NAME };
  } catch (err) {
    storageReady = false;
    storageError = err.message;
    containerClient = null;
    console.error('[storage] Azure Blob Storage initialization failed:', err.message);
    return { configured: true, ready: false, container: CONTAINER_NAME, error: err.message };
  }
}

function getStorageStatus() {
  return {
    configured: Boolean(process.env.AZURE_STORAGE_CONNECTION_STRING),
    ready: storageReady,
    container: CONTAINER_NAME,
    ...(storageError ? { error: storageError } : {})
  };
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'datasheet.txt'));
  return base.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 140) || 'datasheet.txt';
}

async function uploadDatasheet({ buffer, originalName, contentType, projectId }) {
  const safeName = sanitizeFilename(originalName);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const id = crypto.randomBytes(4).toString('hex');
  const prefix = projectId ? String(projectId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60) + '/' : '';
  const blobName = `${prefix}${stamp}-${id}-${safeName}`;

  if (!storageReady || !containerClient) {
    return {
      stored: false,
      mode: 'local-fallback',
      container: CONTAINER_NAME,
      blobName,
      filename: safeName,
      size: buffer.length,
      contentType: contentType || 'application/octet-stream',
      url: null
    };
  }

  const blockBlobClient = containerClient.getBlockBlobClient(blobName);
  await blockBlobClient.uploadData(buffer, {
    blobHTTPHeaders: {
      blobContentType: contentType || 'application/octet-stream',
      blobContentDisposition: `attachment; filename="${safeName}"`
    },
    metadata: {
      original_name: safeName,
      ...(projectId ? { project_id: String(projectId).slice(0, 80) } : {})
    }
  });

  return {
    stored: true,
    mode: 'azure-blob',
    container: CONTAINER_NAME,
    blobName,
    filename: safeName,
    size: buffer.length,
    contentType: contentType || 'application/octet-stream',
    url: blockBlobClient.url
  };
}

async function listDatasheets(limit = 30) {
  const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
  if (!storageReady || !containerClient) {
    return [];
  }
  const items = [];
  for await (const blob of containerClient.listBlobsFlat()) {
    items.push({
      blobName: blob.name,
      size: blob.properties.contentLength,
      contentType: blob.properties.contentType,
      lastModified: blob.properties.lastModified
    });
    if (items.length >= safeLimit) break;
  }
  return items.sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));
}

module.exports = {
  CONTAINER_NAME,
  initStorage,
  getStorageStatus,
  uploadDatasheet,
  listDatasheets
};
