import React, { useState, useEffect, useCallback } from 'react';
import { toast, ToastContainer } from 'react-toastify';
import 'react-toastify/dist/ReactToastify.css';
import './App.css';

// API Calls
const API_URL = process.env.REACT_APP_API_URL || 'http://localhost:3000/api';

const apiFetch = async (endpoint, options = {}) => {
  const response = await fetch(`${API_URL}${endpoint}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...options.headers,
    },
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || `API Error: ${response.status}`);
  }
  return response.json();
};

// ---- small display helpers (pure, no side effects) ----
const getInitials = (name) => {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  const initials = parts.length > 1
    ? `${parts[0][0]}${parts[parts.length - 1][0]}`
    : parts[0].slice(0, 2);
  return initials.toUpperCase();
};

const formatMoney = (orderTotal) => {
  if (!orderTotal) return '—';
  return `${orderTotal.CurrencyCode} ${orderTotal.Amount}`;
};

function App() {
  // State
  const [orders, setOrders] = useState([]);
  const [allOrders, setAllOrders] = useState([]);
  const [buyerInfoCache, setBuyerInfoCache] = useState({});
  const [solicitationCache, setSolicitationCache] = useState({});
  const [reviewRequestsSent, setReviewRequestsSent] = useState(new Set());
  const [loading, setLoading] = useState(false);
  const [checkingReviews, setCheckingReviews] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [dateFilter, setDateFilter] = useState(
    new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
  );
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [showModal, setShowModal] = useState(false);
  const [isFetchingBuyerInfo, setIsFetchingBuyerInfo] = useState(false);
  const [sendingOrderId, setSendingOrderId] = useState(null);
  const [lastRefreshed, setLastRefreshed] = useState(null);

  // ============ PAGINATION STATE ============
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage] = useState(20);
  const [paginatedOrders, setPaginatedOrders] = useState([]);

  // Load orders with date filter
  const loadOrders = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiFetch(
        `/orders?createdAfter=${dateFilter}T00:00:00Z`
      );
      const ordersData = data.payload?.Orders || [];
      setAllOrders(ordersData);

      // Reset to first page when new orders load
      setCurrentPage(1);

      // Fetch buyer info with proper rate limiting - ONLY for first 10 orders
      const ordersToFetch = ordersData.slice(0, 10);
      let fetchedCount = 0;
      let rateLimited = 0;

      for (const order of ordersToFetch) {
        if (order.AmazonOrderId && !buyerInfoCache[order.AmazonOrderId]) {
          try {
            const info = await apiFetch(`/orders/${order.AmazonOrderId}/buyerInfo`);
            if (info._rateLimited) {
              rateLimited++;
            } else {
              setBuyerInfoCache(prev => ({
                ...prev,
                [order.AmazonOrderId]: info.payload || {},
              }));
              fetchedCount++;
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
          } catch (e) {
            // Ignore errors for buyer info
          }
        }
      }

      if (rateLimited > 0) {
        toast.warning(`Rate limited: ${rateLimited} orders couldn't fetch buyer info`);
      }
      if (fetchedCount > 0) {
        toast.success(`Fetched buyer info for ${fetchedCount} orders`);
      }

      toast.success(`Loaded ${ordersData.length} orders`);
      setLastRefreshed(new Date());
    } catch (error) {
      toast.error('Failed to load orders: ' + error.message);
      console.error(error);
    } finally {
      setLoading(false);
    }
  }, [dateFilter]);

  // Load orders when date filter changes
  useEffect(() => {
    loadOrders();
  }, [loadOrders]);

  // Apply status filter and pagination
  useEffect(() => {
    let filtered = allOrders;
    if (statusFilter !== 'all') {
      filtered = allOrders.filter(o => o.OrderStatus === statusFilter);
    }
    setOrders(filtered);

    // Reset to page 1 when filter changes
    setCurrentPage(1);
  }, [allOrders, statusFilter]);

  useEffect(() => {
    const startIndex = (currentPage - 1) * itemsPerPage;
    const endIndex = startIndex + itemsPerPage;
    const paginated = orders.slice(startIndex, endIndex);
    setPaginatedOrders(paginated);
  }, [orders, currentPage, itemsPerPage]);

  // Calculate pagination info
  const totalPages = Math.ceil(orders.length / itemsPerPage);
  const startIndex = (currentPage - 1) * itemsPerPage + 1;
  const endIndex = Math.min(currentPage * itemsPerPage, orders.length);

  // ============ PAGE CHANGE HANDLERS ============
  const goToPage = (page) => {
    if (page >= 1 && page <= totalPages) {
      setCurrentPage(page);
      // Scroll to top of table when changing pages
      document.querySelector('.table-wrapper')?.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const goToNextPage = () => {
    if (currentPage < totalPages) {
      goToPage(currentPage + 1);
    }
  };

  const goToPreviousPage = () => {
    if (currentPage > 1) {
      goToPage(currentPage - 1);
    }
  };

  // Check if review is available for an order
  const checkReviewAvailability = async (orderId) => {
    if (solicitationCache[orderId]) {
      return solicitationCache[orderId];
    }

    try {
      const data = await apiFetch(`/orders/${orderId}/check-review`);
      setSolicitationCache(prev => ({
        ...prev,
        [orderId]: data
      }));
      return data;
    } catch (error) {
      console.error('Error checking review availability:', error);
      return { isAvailable: false, error: error.message };
    }
  };

  // Send review individually
  const sendReview = async (orderId, email, name, order) => {
    if (reviewRequestsSent.has(orderId)) {
      toast.info('📨 Review already sent for this order');
      return;
    }

    setSendingOrderId(orderId);

    try {
      const checkResult = await checkReviewAvailability(orderId);

      if (!checkResult.isAvailable) {
        toast.error(`❌ Cannot send review: ${checkResult.error || 'Not eligible'}`);
        setSendingOrderId(null);
        return;
      }

      const result = await apiFetch('/send-review', {
        method: 'POST',
        body: JSON.stringify({ orderId, email, name, orderDetails: order }),
      });

      if (result.success) {
        setReviewRequestsSent(prev => new Set([...prev, orderId]));
        toast.success(`✅ Review request sent successfully for order ${orderId}`);
        setSolicitationCache(prev => ({
          ...prev,
          [orderId]: { ...prev[orderId], isAvailable: false, sent: true }
        }));
      } else {
        toast.error('❌ Failed to send review: ' + (result.error || 'Unknown error'));
      }
    } catch (error) {
      toast.error('❌ Failed to send review: ' + error.message);
    } finally {
      setSendingOrderId(null);
    }
  };

  // Batch send reviews
  const batchSendReviews = async () => {
    const shippedOrders = orders.filter(
      o => o.OrderStatus === 'Shipped' && !reviewRequestsSent.has(o.AmazonOrderId)
    );

    if (shippedOrders.length === 0) {
      toast.info('No eligible orders to send reviews');
      return;
    }

    setCheckingReviews(true);
    let eligible = 0;
    let sent = 0;
    let failed = 0;

    for (const order of shippedOrders) {
      const orderId = order.AmazonOrderId;
      const buyerInfo = buyerInfoCache[orderId] || {};

      try {
        const checkResult = await checkReviewAvailability(orderId);
        if (checkResult.isAvailable) {
          eligible++;
          await sendReview(orderId, buyerInfo.BuyerEmail, buyerInfo.BuyerName, order);
          sent++;
          await new Promise(resolve => setTimeout(resolve, 1200));
        }
      } catch (error) {
        failed++;
        console.error(`Failed for order ${orderId}:`, error);
      }
    }

    setCheckingReviews(false);
    toast.success(
      `📊 Results: ${eligible} eligible, ${sent} sent successfully${failed > 0 ? `, ${failed} failed` : ''}`
    );
  };

  // Batch check eligibility
  const batchCheckEligibility = async () => {
    const shippedOrders = orders.filter(o => o.OrderStatus === 'Shipped');

    if (shippedOrders.length === 0) {
      toast.info('No shipped orders to check');
      return;
    }

    setCheckingReviews(true);
    let eligible = 0;
    let notEligible = 0;

    const ordersToCheck = shippedOrders.slice(0, 20);

    for (const order of ordersToCheck) {
      const orderId = order.AmazonOrderId;
      try {
        const result = await checkReviewAvailability(orderId);
        if (result.isAvailable) {
          eligible++;
        } else {
          notEligible++;
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      } catch (error) {
        notEligible++;
      }
    }

    setCheckingReviews(false);
    const remaining = shippedOrders.length - ordersToCheck.length;
    toast.success(
      `📊 Check complete: ${eligible} eligible, ${notEligible} not eligible` +
      (remaining > 0 ? ` (${remaining} more orders not checked due to rate limits)` : '')
    );
  };

  // Fetch buyer info with rate limiting
  const fetchBuyerInfoBatch = async () => {
    setIsFetchingBuyerInfo(true);
    let fetched = 0;
    let rateLimited = 0;
    let failed = 0;

    const ordersToFetch = orders.slice(0, 10);

    for (const order of ordersToFetch) {
      const orderId = order.AmazonOrderId;
      if (orderId && !buyerInfoCache[orderId]) {
        try {
          const info = await apiFetch(`/orders/${orderId}/buyerInfo`);
          if (info._rateLimited) {
            rateLimited++;
          } else {
            setBuyerInfoCache(prev => ({
              ...prev,
              [orderId]: info.payload || {},
            }));
            fetched++;
          }
          await new Promise(resolve => setTimeout(resolve, 1000));
        } catch (e) {
          failed++;
        }
      }
    }

    setIsFetchingBuyerInfo(false);

    if (fetched > 0) toast.success(`Fetched buyer info for ${fetched} orders`);
    if (rateLimited > 0) toast.warning(`Rate limited: ${rateLimited} orders`);
    if (failed > 0) toast.error(`Failed to fetch: ${failed} orders`);
  };

  // Get stats
  const getStats = () => {
    const total = allOrders.length;
    const shipped = allOrders.filter(o => o.OrderStatus === 'Shipped').length;
    const canceled = allOrders.filter(o => o.OrderStatus === 'Canceled').length;
    return { total, shipped, canceled, reviews: reviewRequestsSent.size };
  };

  const stats = getStats();

  // View order details
  const viewOrder = (order) => {
    setSelectedOrder(order);
    setShowModal(true);
    if (order.AmazonOrderId && !solicitationCache[order.AmazonOrderId]) {
      checkReviewAvailability(order.AmazonOrderId);
    }
  };

  return (
    <div className="app">
      <nav className="navbar">
        <div className="navbar-brand">
          <span className="navbar-brand-mark">
            <i className="fab fa-amazon"></i>
          </span>
          <div className="navbar-brand-text">
            <span>
              Review Manager
              <span className="badge">SP-API</span>
            </span>
            <span className="navbar-subtitle">Automated review request pipeline</span>
          </div>
        </div>
        <div className="navbar-actions">
          <span className="status">
            <span className="status-dot online"></span>
            Connected
            {lastRefreshed && (
              <span className="status-timestamp">
                &nbsp;· updated {lastRefreshed.toLocaleTimeString()}
              </span>
            )}
          </span>
          <button className="btn btn-primary btn-sm" onClick={loadOrders} disabled={loading}>
            <i className={`fas fa-sync ${loading ? 'fa-spin' : ''}`}></i> Refresh
          </button>
        </div>
      </nav>

      <div className="container">
        <div className="page-heading">
          <h1>Orders</h1>
          <p>Track order status and manage post-purchase review requests.</p>
        </div>

        {/* Stats */}
        <div className="stats-grid">
          <div className="stat-card">
            <span className="icon-badge"><i className="fas fa-shopping-cart"></i></span>
            <div className="label">Total Orders</div>
            <div className="value">{stats.total}</div>
          </div>
          <div className="stat-card">
            <span className="icon-badge"><i className="fas fa-truck"></i></span>
            <div className="label">Shipped</div>
            <div className="value">{stats.shipped}</div>
          </div>
          <div className="stat-card">
            <span className="icon-badge"><i className="fas fa-times-circle"></i></span>
            <div className="label">Canceled</div>
            <div className="value">{stats.canceled}</div>
          </div>
          <div className="stat-card">
            <span className="icon-badge"><i className="fas fa-envelope"></i></span>
            <div className="label">Review Requests</div>
            <div className="value">{stats.reviews}</div>
          </div>
        </div>

        {/* Filters */}
        <div className="filters-bar">
          <div className="filter-group">
            <label><i className="fas fa-filter"></i> Status</label>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="all">All Orders</option>
              <option value="Shipped">Shipped</option>
              <option value="Canceled">Canceled</option>
              <option value="Pending">Pending</option>
              <option value="Unshipped">Unshipped</option>
            </select>
          </div>
          <div className="filter-group">
            <label><i className="fas fa-calendar"></i> From</label>
            <input
              type="date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
            />
          </div>
          <div className="filters-actions">
            <button
              className="btn btn-outline btn-sm"
              onClick={batchCheckEligibility}
              disabled={checkingReviews}
            >
              <i className="fas fa-search"></i> {checkingReviews ? 'Checking...' : 'Check Eligibility'}
            </button>

            <button
              className="btn btn-outline btn-sm"
              onClick={fetchBuyerInfoBatch}
              disabled={isFetchingBuyerInfo}
            >
              <i className="fas fa-users"></i> {isFetchingBuyerInfo ? 'Fetching...' : 'Fetch Buyer Info'}
            </button>

            <button
              className="btn btn-success btn-sm"
              onClick={batchSendReviews}
              disabled={checkingReviews}
            >
              <i className="fas fa-paper-plane"></i> {checkingReviews ? 'Processing...' : 'Request All Reviews'}
            </button>
          </div>
        </div>

        {/* Orders Table */}
        <div className="table-wrapper">
          <div className="table-header">
            <h3><i className="fas fa-list"></i> Orders</h3>
            <span className="table-count">
              {orders.length} orders {statusFilter !== 'all' && `(filtered from ${allOrders.length})`}
            </span>
          </div>
          <div className="table-responsive">
            <table>
              <thead>
                <tr>
                  <th>Order ID</th>
                  <th>Date</th>
                  <th>Status</th>
                  <th>Total</th>
                  <th>Buyer</th>
                  <th>Eligible</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan="7">
                      <div className="table-loading">
                        <i className="fas fa-circle-notch fa-spin"></i>
                        Loading orders…
                      </div>
                    </td>
                  </tr>
                ) : orders.length === 0 ? (
                  <tr>
                    <td colSpan="7">
                      <div className="empty-state">
                        <i className="fas fa-inbox"></i>
                        <p>No orders found</p>
                        <small>
                          {statusFilter !== 'all'
                            ? `No orders with status "${statusFilter}"`
                            : 'Try adjusting your date filter'}
                        </small>
                      </div>
                    </td>
                  </tr>
                ) : (
                  paginatedOrders.map((order) => {
                    const id = order.AmazonOrderId;
                    const buyerInfo = buyerInfoCache[id] || {};
                    const solicitationStatus = solicitationCache[id];
                    const isSent = reviewRequestsSent.has(id);
                    const isEligible = solicitationStatus?.isAvailable || false;
                    const isSending = sendingOrderId === id;

                    return (
                      <tr key={id}>
                        <td><strong className="text-mono">{id}</strong></td>
                        <td className="text-faint">
                          {order.PurchaseDate ? new Date(order.PurchaseDate).toLocaleDateString() : '—'}
                        </td>
                        <td>
                          <span className={`status-badge ${order.OrderStatus?.toLowerCase() || ''}`}>
                            {order.OrderStatus || 'Unknown'}
                          </span>
                        </td>
                        <td className="text-mono">{formatMoney(order.OrderTotal)}</td>
                        <td>
                          {buyerInfo.BuyerName || buyerInfo.BuyerEmail ? (
                            <div className="buyer-cell">
                              <span className="avatar">{getInitials(buyerInfo.BuyerName)}</span>
                              <div>
                                <div>{buyerInfo.BuyerName || '—'}</div>
                                <div className="text-faint" style={{ fontSize: '0.74rem' }}>
                                  {buyerInfo.BuyerEmail || '—'}
                                </div>
                              </div>
                            </div>
                          ) : (
                            <span className="text-faint">—</span>
                          )}
                        </td>
                        <td>
                          {solicitationStatus ? (
                            isEligible ? (
                              <span className="status-badge success">Eligible</span>
                            ) : (
                              <span className="status-badge error">Not eligible</span>
                            )
                          ) : (
                            <button
                              className="action-btn"
                              onClick={() => checkReviewAvailability(id)}
                              title="Check eligibility"
                            >
                              <i className="fas fa-question-circle"></i>
                            </button>
                          )}
                        </td>
                        <td>
                          <button
                            className="action-btn"
                            onClick={() => viewOrder(order)}
                            title="View order details"
                          >
                            <i className="fas fa-eye"></i>
                          </button>

                          <button
                            className="action-btn email"
                            onClick={() => {
                              const info = buyerInfoCache[id] || {};
                              sendReview(id, info.BuyerEmail, info.BuyerName, order);
                            }}
                            disabled={isSent || !isEligible || isSending}
                            title={
                              isSending ? 'Sending...' :
                              isSent ? 'Already sent' :
                              !isEligible ? 'Not eligible' :
                              'Send review request'
                            }
                          >
                            {isSending ? (
                              <i className="fas fa-spinner fa-spin"></i>
                            ) : isSent ? (
                              <i className="fas fa-check-circle" style={{ color: 'var(--color-success)' }}></i>
                            ) : (
                              <i className="fas fa-envelope"></i>
                            )}
                          </button>

                          {!solicitationStatus && (
                            <button
                              className="action-btn"
                              onClick={() => checkReviewAvailability(id)}
                              title="Check eligibility"
                            >
                              <i className="fas fa-sync"></i>
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* ============ PAGINATION CONTROLS ============ */}
          {orders.length > 0 && !loading && (
            <div className="pagination-container">
              <div className="pagination-info">
                Showing {startIndex} to {endIndex} of {orders.length} orders
                {statusFilter !== 'all' && ` (filtered from ${allOrders.length} total)`}
              </div>
              <div className="pagination-controls">
                <button
                  className="pagination-btn"
                  onClick={goToPreviousPage}
                  disabled={currentPage === 1}
                  title="Previous page"
                >
                  <i className="fas fa-chevron-left"></i>
                </button>

                <div className="pagination-pages">
                  {[...Array(totalPages)].map((_, index) => {
                    const page = index + 1;
                    // Show first page, last page, current page, and neighbors
                    if (
                      page === 1 ||
                      page === totalPages ||
                      (page >= currentPage - 1 && page <= currentPage + 1)
                    ) {
                      return (
                        <button
                          key={page}
                          className={`pagination-page ${currentPage === page ? 'active' : ''}`}
                          onClick={() => goToPage(page)}
                        >
                          {page}
                        </button>
                      );
                    } else if (page === currentPage - 2 || page === currentPage + 2) {
                      return <span key={page} className="pagination-ellipsis">···</span>;
                    }
                    return null;
                  })}
                </div>

                <button
                  className="pagination-btn"
                  onClick={goToNextPage}
                  disabled={currentPage === totalPages}
                  title="Next page"
                >
                  <i className="fas fa-chevron-right"></i>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Modal */}
      {showModal && selectedOrder && (
        <div className="modal-overlay" onClick={() => setShowModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2><i className="fas fa-box"></i> Order Details</h2>
              <button className="modal-close" onClick={() => setShowModal(false)}>×</button>
            </div>
            <div className="modal-body">
              <div className="detail-row">
                <span className="label">Order ID</span>
                <span className="value text-mono">{selectedOrder.AmazonOrderId}</span>
              </div>
              <div className="detail-row">
                <span className="label">Status</span>
                <span className="value">
                  <span className={`status-badge ${selectedOrder.OrderStatus?.toLowerCase() || ''}`}>
                    {selectedOrder.OrderStatus}
                  </span>
                </span>
              </div>
              <div className="detail-row">
                <span className="label">Purchase Date</span>
                <span className="value">
                  {selectedOrder.PurchaseDate ? new Date(selectedOrder.PurchaseDate).toLocaleString() : '—'}
                </span>
              </div>
              <div className="detail-row">
                <span className="label">Total</span>
                <span className="value">{formatMoney(selectedOrder.OrderTotal)}</span>
              </div>
              <div className="detail-row">
                <span className="label">Fulfillment</span>
                <span className="value">{selectedOrder.FulfillmentChannel || '—'}</span>
              </div>
              {selectedOrder.ShippingAddress && (
                <div className="detail-row">
                  <span className="label">Shipping</span>
                  <span className="value">
                    {selectedOrder.ShippingAddress.City || ''}, {selectedOrder.ShippingAddress.StateOrRegion || ''}
                  </span>
                </div>
              )}
              {selectedOrder.AmazonOrderId && solicitationCache[selectedOrder.AmazonOrderId] && (
                <div className="detail-row" style={{ borderBottom: 'none' }}>
                  <span className="label">Review Request</span>
                  <span className="value">
                    {solicitationCache[selectedOrder.AmazonOrderId].isAvailable ? (
                      <span className="status-badge success">Eligible to send</span>
                    ) : (
                      <span className="status-badge error">Not eligible</span>
                    )}
                  </span>
                </div>
              )}
              <div className="detail-row" style={{ borderBottom: 'none', paddingTop: '12px' }}>
                <span className="label">Buyer</span>
                <span className="value">
                  {buyerInfoCache[selectedOrder.AmazonOrderId] ? (
                    <>
                      <strong>{buyerInfoCache[selectedOrder.AmazonOrderId].BuyerName || '—'}</strong><br />
                      {buyerInfoCache[selectedOrder.AmazonOrderId].BuyerEmail || '—'}
                    </>
                  ) : (
                    'No buyer info available'
                  )}
                </span>
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-outline" onClick={() => setShowModal(false)}>Close</button>
              <button
                className="btn btn-primary"
                onClick={async () => {
                  const info = buyerInfoCache[selectedOrder.AmazonOrderId] || {};
                  await sendReview(
                    selectedOrder.AmazonOrderId,
                    info.BuyerEmail,
                    info.BuyerName,
                    selectedOrder
                  );
                }}
                disabled={
                  reviewRequestsSent.has(selectedOrder.AmazonOrderId) ||
                  !solicitationCache[selectedOrder.AmazonOrderId]?.isAvailable ||
                  sendingOrderId === selectedOrder.AmazonOrderId
                }
              >
                {sendingOrderId === selectedOrder.AmazonOrderId ? (
                  <><i className="fas fa-spinner fa-spin"></i> Sending...</>
                ) : reviewRequestsSent.has(selectedOrder.AmazonOrderId) ? (
                  <><i className="fas fa-check-circle"></i> Already Sent</>
                ) : (
                  <><i className="fas fa-envelope"></i> Send Review Request</>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      <ToastContainer
        position="bottom-right"
        autoClose={4000}
        hideProgressBar={false}
        newestOnTop
        closeOnClick
        rtl={false}
        pauseOnFocusLoss
        draggable
        pauseOnHover
        theme="dark"
      />
    </div>
  );
}

export default App;



